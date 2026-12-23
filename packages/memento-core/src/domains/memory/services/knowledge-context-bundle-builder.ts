/**
 * memory_injection / 개인 지식 Agent가 공유하는 컨텍스트 번들 구성 로직.
 * 하이브리드 검색 → project/owner 필터 → (선택) consolidation 메타 갱신 → 토큰 예산 내 요약 → 프롬프트 문자열
 */

import type Database from 'better-sqlite3';
import type { MemoryType } from '../../../shared/types/memory.types.js';
import { emitTfidfFallbackWarningIfNeeded } from '../../../shared/utils/embedding-provider-diagnostics.js';
import { logger } from '../../../shared/utils/logger.js';
import { isFullMemoryItemTypeSet } from '../../../shared/utils/type-guards.js';
import type {
  HybridSearchEngine,
  HybridSearchResult,
  GateItemScore,
  RelevanceGateOutcome,
} from '../../search/index.js';
import { overlayWorkRecordDisplay } from '../remember/work-record.js';
import { hideAttachmentText } from '../attachment/attachment-auto-text.js';
import type { MetaMemoryService } from '../introspection/meta-memory-service.js';
import {
  buildItemFilterMeta,
  type ItemFilterMeta,
} from './injection-item-filter.js';

export type { ItemFilterMeta } from './injection-item-filter.js';

export interface KnowledgeContextBundleBuilderDeps {
  db: Database.Database;
  hybridSearchEngine: HybridSearchEngine;
  /** 있으면 프롬프트에 넣은 기억의 쓰인 시각을 남긴다 (#1751) */
  metaMemoryService?: Pick<MetaMemoryService, 'recordUse'>;
}

export interface KnowledgeContextBundleParams {
  query: string;
  tokenBudget?: number;
  maxMemories?: number;
  /** core/vault 제거·검증된 타입만 전달 */
  memoryTypes?: MemoryType[];
  projectId?: string;
  ownerId?: string | string[];
  /**
   * #1682 memory_injection 전용. 미지정 또는 ≤0 이면 항목 필터 끔.
   * 개인 지식 Agent 경로는 넘기지 않는다.
   */
  itemScoreMin?: number;
  /**
   * 서버 표시 경계(#1937 첨부 조회 줄, #1943 부분 대체 줄)를 만드는 로더. 검색 뒤 후보 id 로 한 번 비동기로 읽고,
   * 남은 id 목록을 받아 경계 전체 글(줄이 없으면 '')을 돌려주는 동기 렌더러를 준다.
   * 경계는 저장 자료 경계 밖에 붙지만 응답 상한은 같아서, 본문과 이 글을 합쳐 tokenBudget 을 넘지 않을 때까지 뒤 항목부터 뺀다.
   */
  loadServerNotes?: (candidateIds: string[]) => Promise<(keptIds: string[]) => string>;
}

export interface KnowledgeContextBundle {
  /** 기억 본문. 모델에 넣는 출구가 `fenceStoredMaterial` 로 감싼다 */
  promptText: string;
  /** 요약에 포함된 기억 개수 */
  itemCount: number;
  /** 프롬프트에 실린 기억 id, 프롬프트 순서 (#1932) */
  memoryIds: string[];
  tokenEstimate: number;
  /** 서버 표시 경계 전체 글(loadServerNotes 를 넘기지 않았거나 줄이 없으면 ''). 저장 자료 경계 밖에 붙이고 tokenEstimate 에는 들어 있지 않다 */
  serverNotesText: string;
  /** Agent Loop 메타용 한 줄 요약 */
  contextSummary: string;
  query: string;
  /** 하이브리드 검색 1위 기억 ID (앵커 자동 설정용) */
  topMemoryId?: string;
  /** #1682 항목 필터 결과. memory_injection 이 응답 최상위에 싣는다. */
  itemFilter?: ItemFilterMeta;
  /** 텔레메트리용: 마지막 검색의 게이트 판정 */
  rejectionGate?: RelevanceGateOutcome;
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** 본문 뒤에 붙는 글의 토큰. 앞 글과 잇는 빈 줄(2글자)까지 본문과 같은 4글자 1토큰으로 센다. */
export function sectionTokens(text: string): number {
  return text ? Math.ceil((text.length + 2) / 4) : 0;
}

function getMemoryTypeEmoji(type: string): string {
  const emojiMap: Record<string, string> = {
    working: '🧠',
    episodic: '📝',
    semantic: '📚',
    procedural: '⚙️',
  };
  return emojiMap[type] || '💭';
}

function summarizeMemoryContent(content: string, maxTokens: number): string {
  const words = content.split(' ');
  const maxWords = Math.floor(maxTokens / 1.5);

  if (words.length <= maxWords) {
    return content;
  }

  const sentences = content.split(/[.!?]+/).filter((s) => s.trim().length > 0);

  if (sentences.length <= 2) {
    return words.slice(0, maxWords).join(' ') + '...';
  }

  const firstSentence = sentences[0]?.trim() || '';
  const lastSentence = sentences[sentences.length - 1]?.trim() || '';
  const middleSentences = sentences.slice(1, -1);

  let summary = firstSentence;
  let remainingWords = maxWords - firstSentence.split(' ').length;

  if (remainingWords > 0 && middleSentences.length > 0) {
    const middleText = middleSentences.join('. ');
    const middleWords = middleText.split(' ');
    const middleWordsToInclude = Math.min(remainingWords - lastSentence.split(' ').length, middleWords.length);

    if (middleWordsToInclude > 0) {
      summary += ' ' + middleWords.slice(0, middleWordsToInclude).join(' ');
      remainingWords -= middleWordsToInclude;
    }
  }

  if (remainingWords > 0) {
    summary += ' ' + lastSentence;
  }

  return summary + (summary.length < content.length ? '...' : '');
}

type MemorySummary = { id: string; content: string; type: string; importance: number; summary: string };

function summarizeMemories(
  memories: HybridSearchResult[],
  tokenBudget: number,
  maxMemories: number,
): Array<{ id: string; content: string; type: string; importance: number; summary: string }> {
  const summaries: Array<{ id: string; content: string; type: string; importance: number; summary: string }> = [];
  let usedTokens = 0;
  const maxTokensPerMemory = Math.floor(tokenBudget / maxMemories);

  // #1177: 순위 출처는 엔진의 finalScore 하나다. raw importance 를 더하면 폭이 8배라 엔진 순위가 뒤집힌다.
  const selectedMemories = memories.slice(0, maxMemories);

  for (const memory of selectedMemories) {
    if (usedTokens >= tokenBudget) break;

    const summary = summarizeMemoryContent(memory.content, maxTokensPerMemory);
    const summaryTokens = estimateTokens(summary);

    if (usedTokens + summaryTokens <= tokenBudget) {
      summaries.push({
        id: memory.id,
        content: memory.content,
        type: memory.type,
        importance: memory.importance,
        summary,
      });
      usedTokens += summaryTokens;
    }
  }

  return summaries;
}

/** loadServerNotes 를 넘긴 호출에서 예산이 모자라 한 건도 싣지 못했을 때의 본문. 검색 결과가 없을 때와 가른다. */
const BUDGET_TOO_SMALL_TEXT = '토큰 예산이 모자라 기억을 싣지 못했습니다.';

/**
 * 요약은 본문만 예산에 맞춘다. 항목 머리와 뒤에 붙일 서버 표시 경계까지 합쳐 상한을 지키게 한다 (#1943).
 * 처음 요약에 실린 항목들 안에서만 고친다. 같은 항목들로 넘친 몫만큼 요약을 줄여 보고, 그래도 넘치면
 * 뒤에서 한 건씩 빼며 다시 해 본다. 처음에 맞으면 그대로 돌려줘 예산 안의 응답은 글자 그대로 같다.
 */
function summarizeWithinBudget(
  memories: HybridSearchResult[],
  tokenBudget: number,
  maxMemories: number,
  renderServerNotes: ((keptIds: string[]) => string) | undefined,
): MemorySummary[] {
  const summary = summarizeMemories(memories, tokenBudget, maxMemories);
  if (!renderServerNotes) {
    return summary;
  }
  const overBy = (rows: MemorySummary[]) =>
    estimateTokens(formatMemoryPrompt(rows)) + sectionTokens(renderServerNotes(rows.map((row) => row.id))) - tokenBudget;
  if (overBy(summary) <= 0) {
    return summary;
  }
  const byId = new Map(memories.map((memory) => [memory.id, memory]));
  const chosen = summary.flatMap((row) => byId.get(row.id) ?? []);
  for (let count = chosen.length; count > 0; count -= 1) {
    const items = chosen.slice(0, count);
    let reserve = 0;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const rows = summarizeMemories(items, Math.max(0, tokenBudget - reserve), maxMemories);
      const over = overBy(rows);
      if (over <= 0) {
        return rows;
      }
      reserve += over;
    }
  }
  return [];
}

/** 실린 항목이 있을 때만 서버 표시 경계를 만든다 */
function serverNotesFor(summary: MemorySummary[], render: ((keptIds: string[]) => string) | undefined): string {
  return summary.length > 0 && render ? render(summary.map((row) => row.id)) : '';
}

/** 예산을 맞춘 호출(budgetFitted)에서 한 건도 못 실었으면 검색 결과 없음과 다른 문구, 토큰 0. */
function renderSummary(
  summary: MemorySummary[],
  budgetFitted: boolean,
): { formattedPrompt: string; tokenEstimate: number } {
  if (summary.length === 0 && budgetFitted) {
    return { formattedPrompt: BUDGET_TOO_SMALL_TEXT, tokenEstimate: 0 };
  }
  const formattedPrompt = formatMemoryPrompt(summary);
  return { formattedPrompt, tokenEstimate: estimateTokens(formattedPrompt) };
}

const OTHER_LINE_BREAKS = /\r\n?|[\u2028\u2029\u0085]/g;
/** 항목 머리(「## 2.」) 모양. 앞뒤의 공백과 서식 문자, 전각 글자(NFKC)도 같은 모양으로 본다 */
const ITEM_HEADING = /^[\s\p{Cf}]*#{1,6}[\s\p{Cf}]*\p{Nd}+\./u;

/** 서버 표시 경계가 기억을 번호로 가리키니(#1937 9.2) 본문 안의 항목 머리 모양 줄에 「> 」 를 붙여 가짜 항목이 번호를 가로채지 못하게 한다 */
function quoteItemHeadings(text: string): string {
  return text
    .replace(OTHER_LINE_BREAKS, '\n')
    .split('\n')
    .map((line) => (ITEM_HEADING.test(line.normalize('NFKC')) ? `> ${line}` : line))
    .join('\n');
}

function formatMemoryPrompt(
  summaries: Array<{ id: string; content: string; type: string; importance: number; summary: string }>,
): string {
  if (summaries.length === 0) {
    return '관련 기억을 찾을 수 없습니다.';
  }

  let prompt = `# 관련 기억 (${summaries.length}개)\n\n`;

  summaries.forEach((memory, index) => {
    const typeEmoji = getMemoryTypeEmoji(memory.type);
    const importanceStars = '★'.repeat(Math.ceil(memory.importance * 5));

    prompt += `## ${index + 1}. ${typeEmoji} ${memory.type.toUpperCase()} 기억\n`;
    prompt += `**중요도**: ${importanceStars} (${memory.importance.toFixed(2)})\n`;
    prompt += `**내용**: ${quoteItemHeadings(memory.summary)}\n\n`;
  });

  return prompt.trimEnd();
}

function filterByOwner(memories: HybridSearchResult[], ownerId?: string | string[]): HybridSearchResult[] {
  if (ownerId === undefined || ownerId === null) {
    return memories;
  }
  const ownerIds = Array.isArray(ownerId) ? ownerId : [ownerId];
  return memories.filter((m) => m.owner_id != null && ownerIds.includes(String(m.owner_id)));
}

/** Adaptive overfetch hard cap (#811 FR-003 / R2): min(maxMemories×16, 100). */
const SEARCH_LIMIT_MULTIPLIER_CAP = 16;
const SEARCH_LIMIT_ABSOLUTE_CAP = 100;

function searchLimitHardCap(maxMemories: number): number {
  return Math.min(maxMemories * SEARCH_LIMIT_MULTIPLIER_CAP, SEARCH_LIMIT_ABSOLUTE_CAP);
}

/** 중복 판정 키 길이. 500자로 잘린 사본과 원문 행이 같은 그룹이 되도록 프리픽스를 쓴다. */
const DEDUPE_KEY_LENGTH = 200;

function dedupeKey(content: string): string {
  return content
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/…$/, '')
    .slice(0, DEDUPE_KEY_LENGTH);
}

/**
 * 같은 본문의 사본이 토큰 예산을 먹는 것을 막는다 (#1137).
 *
 * 폴백 content가 원본 episodic 본문을 그대로 쓰던 시기(#768 경로)에 만들어진 사본이 대상이다.
 * 한계: 앞 200자가 같고 뒤가 다른 별개 기억은 한 건으로 합쳐진다. 실측 사본은 전부 바이트
 * 동일이라 현재 데이터에서는 위험이 없고, 정확 비교로 좁히려면 DEDUPE_KEY_LENGTH 절단을 없애면 된다.
 */
function dedupeByContent(memories: HybridSearchResult[]): {
  unique: HybridSearchResult[];
  excluded: number;
} {
  const representatives = new Map<string, HybridSearchResult>();

  for (const memory of memories) {
    const key = dedupeKey(memory.content);
    const kept = representatives.get(key);
    if (!kept) {
      representatives.set(key, memory);
      continue;
    }
    // #1177: 대표도 엔진 순위(finalScore)만으로 고른다. 요약 단계와 같은 기준이다.
    if (memory.finalScore > kept.finalScore || (memory.finalScore === kept.finalScore && memory.id < kept.id)) {
      representatives.set(key, memory);
    }
  }

  const unique = memories.filter((memory) => representatives.get(dedupeKey(memory.content)) === memory);
  return { unique, excluded: memories.length - unique.length };
}

/**
 * memory_injection과 동일한 검색·요약·포맷 경로로 컨텍스트 번들을 생성합니다.
 */
export async function buildKnowledgeContextBundle(
  deps: KnowledgeContextBundleBuilderDeps,
  params: KnowledgeContextBundleParams,
): Promise<KnowledgeContextBundle> {
  const {
    query,
    tokenBudget = 1000,
    maxMemories = 5,
    memoryTypes: filteredMemoryTypes,
    projectId,
    ownerId,
    itemScoreMin,
  } = params;

  const finalMemoryTypes: MemoryType[] | undefined =
    filteredMemoryTypes && filteredMemoryTypes.length > 0
      ? isFullMemoryItemTypeSet(filteredMemoryTypes)
        ? undefined
        : filteredMemoryTypes
      : undefined;

  const hasScope = Boolean(
    (projectId && projectId.length > 0) ||
      (ownerId !== undefined &&
        ownerId !== null &&
        (Array.isArray(ownerId) ? ownerId.length > 0 : String(ownerId).length > 0)),
  );
  const baseMultiplier = hasScope ? 6 : 2;
  const hardCap = searchLimitHardCap(maxMemories);
  let searchLimit = Math.min(maxMemories * baseMultiplier, hardCap);

  const searchFilters = {
    type: finalMemoryTypes,
    ...(projectId && projectId.length > 0 ? { project_id: projectId } : {}),
    ...(ownerId !== undefined && ownerId !== null ? { owner_id: ownerId } : {}),
  };

  let memories: HybridSearchResult[];
  let excludedDuplicateEarly: number;
  let tfidfEmitted = false;
  let lastRejectionGate: RelevanceGateOutcome | undefined;
  let lastGateItemScores: GateItemScore[] | undefined;

  // #811: 조기 필터 + adaptive overfetch — 고정 *2/*6 shortlist+사후필터만으로는 고비율 손상 시 예산 고갈.
  for (;;) {
    const searchResult = await deps.hybridSearchEngine.search(deps.db, {
      query,
      filters: searchFilters,
      limit: searchLimit,
      vectorWeight: 0.7,
      textWeight: 0.3,
    });

    lastRejectionGate = searchResult.rejection_gate;
    lastGateItemScores = searchResult.gate_item_scores;

    if (!tfidfEmitted) {
      emitTfidfFallbackWarningIfNeeded(
        searchResult.fallback_used,
        searchResult.query_embedding_providers,
        searchResult.tfidf_query_embedding_fallback,
        searchResult.tfidf_query_embedding_fallback_providers,
      );
      tfidfEmitted = true;
    }

    // project_id / owner_id는 하이브리드 검색 filters 및 SQL(텍스트·VEC·임베딩 fallback)에서 적용됨.
    let candidates: HybridSearchResult[] = searchResult.items;
    if (projectId) {
      candidates = candidates.filter((m) => m.project_id != null && m.project_id === projectId);
    }
    candidates = filterByOwner(candidates, ownerId);

    // #1137: 중복 제거를 루프 안에서 해야 사본이 걷힌 만큼 searchLimit이 확장돼 예산이 굶지 않는다.
    const { unique, excluded: excludedDuplicates } = dedupeByContent(candidates);
    memories = unique;
    excludedDuplicateEarly = excludedDuplicates;

    if (memories.length >= maxMemories) {
      break;
    }
    if (searchLimit >= hardCap) {
      break;
    }
    // 엔진이 limit보다 적게 반환하면 더 이상 후보가 없음
    if (searchResult.items.length < searchLimit) {
      break;
    }

    const nextLimit = Math.min(searchLimit * 2, hardCap);
    if (nextLimit <= searchLimit) {
      break;
    }
    searchLimit = nextLimit;
  }

  const { unique: dedupedClean, excluded: excludedDuplicatePost } = dedupeByContent(memories);
  memories = dedupedClean;
  const duplicateCount = excludedDuplicateEarly + excludedDuplicatePost;
  if (duplicateCount > 0) {
    logger.warn('[knowledge-context-bundle] 중복 본문 기억 제외', {
      excluded: duplicateCount,
      hint: 'migration 048-repair-duplicate-semantic-content applies on server start',
    });
  }

  // #1682 항목 필터는 재검색 루프 뒤. 루프 안에 넣으면 재검색과 게이트 호출만 늘고 항목은 안 는다.
  const filtered = buildItemFilterMeta({
    itemScoreMin,
    rejectionGate: lastRejectionGate,
    memoriesBefore: memories,
    gateItemScores: lastGateItemScores,
  });
  memories = filtered.memories;
  const itemFilter = filtered.itemFilter;

  logger.debug('[knowledge-context-bundle] 검색된 기억', { count: memories.length });

  if (memories.length === 0) {
    const emptyText = '관련 기억을 찾을 수 없습니다.';
    return {
      promptText: emptyText,
      itemCount: 0,
      memoryIds: [],
      tokenEstimate: 0,
      serverNotesText: '',
      contextSummary: '관련 기억 0건',
      query,
      itemFilter,
      rejectionGate: lastRejectionGate,
    };
  }

  const renderServerNotes = await params.loadServerNotes?.(memories.slice(0, maxMemories).map((memory) => memory.id));
  const summary = summarizeWithinBudget(
    hideAttachmentText(deps.db, overlayWorkRecordDisplay(deps.db, memories)),
    tokenBudget,
    maxMemories,
    renderServerNotes,
  );
  const { formattedPrompt, tokenEstimate } = renderSummary(summary, params.loadServerNotes !== undefined);
  const serverNotesText = serverNotesFor(summary, renderServerNotes);

  const typeCounts = summary.reduce<Record<string, number>>((acc, row) => {
    acc[row.type] = (acc[row.type] ?? 0) + 1;
    return acc;
  }, {});
  const breakdown = Object.entries(typeCounts)
    .map(([t, n]) => `${t} ${n}`)
    .join(', ');
  const contextSummary = `관련 기억 ${summary.length}건 (${breakdown}), 추정 토큰 ${tokenEstimate}`;

  if (deps.metaMemoryService) {
    try {
      deps.metaMemoryService.recordUse(summary.map((row) => row.id));
    } catch (error) {
      logger.warn('[knowledge-context-bundle] 쓰인 시각 기록 실패', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  logger.info('[knowledge-context-bundle] 완료', {
    memoryCount: summary.length,
    tokenCount: tokenEstimate,
  });

  return {
    promptText: formattedPrompt,
    itemCount: summary.length,
    memoryIds: summary.map((row) => row.id),
    tokenEstimate,
    serverNotesText,
    contextSummary,
    query,
    topMemoryId: summary[0]?.id,
    itemFilter,
    rejectionGate: lastRejectionGate,
  };
}
