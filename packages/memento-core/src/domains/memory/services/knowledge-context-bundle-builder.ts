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
import { GATE_WINDOW } from '../../search/index.js';
import { overlayWorkRecordDisplay } from '../remember/work-record.js';
import type { OutboundFilter } from '../../../shared/utils/attachment-egress.js';
import { hideAttachmentText } from '../attachment/attachment-auto-text.js';
import type { MetaMemoryService } from '../introspection/meta-memory-service.js';
import {
  buildItemFilterMeta,
  type ItemFilterMeta,
} from './injection-item-filter.js';
import { memoryDateLabels } from '../repositories/memory-item-repository.js';

import {
  renderSummary,
  summarizeWithinBudget,
  type FittedSummary,
  type ServerNoteLines,
} from './knowledge-context-bundle-text.js';

export type { ItemFilterMeta } from './injection-item-filter.js';
export { sectionTokens, type ServerNoteLines } from './knowledge-context-bundle-text.js';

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
  /** 묶음을 서버가 모델에 직접 보내는 경로(개인 지식 Agent)가 넘긴다. 보내지 않는 기억을 빼고 다음 순위로 채운다 (#1937) */
  outbound?: OutboundFilter;
  /**
   * 서버 표시 줄을 만드는 로더. 검색 뒤 후보 id 로 한 번 비동기로 읽고, 남은 id 목록을 받아 줄을 돌려주는 동기 렌더러를 준다.
   * 줄은 저장 자료 경계 밖에 붙지만 응답 상한은 같아서, 본문과 합쳐 tokenBudget 을 넘지 않게 맞춘다.
   */
  loadServerNotes?: (candidateIds: string[]) => Promise<(keptIds: string[]) => ServerNoteLines>;
  /** memory_injection 전용. 개인 지식 Agent 경로는 밖의 모델로 가므로 넘기지 않는다. */
  showDates?: boolean;
  /** 넘기면 잘린 기억에서 이 글의 낱말이 많은 문장을 먼저 남긴다. memory_injection 전용 */
  sentenceQuery?: string;
  /** 수면 통합 요약을 후보에서 뺀다. memory_injection 경로만 켠다. */
  excludeConsolidationSummaries?: boolean;
}

export interface KnowledgeContextBundle {
  /** 기억 본문. 모델에 넣는 출구가 `fenceStoredMaterial` 로 감싼다 */
  promptText: string;
  /** 요약에 포함된 기억 개수 */
  itemCount: number;
  /** 프롬프트에 실린 기억 id, 프롬프트 순서 (#1932) */
  memoryIds: string[];
  tokenEstimate: number;
  /** 서버 표시 줄. 부르는 쪽이 `fenceServerNotes` 로 감싸 저장 자료 경계 밖에 붙이고, tokenEstimate 에는 들어 있지 않다 */
  serverNoteLines: string[];
  /** 같은 기억을 시각 없이 맞춘 본문. 시각이 연관 기억을 밀어내면 memory_injection 이 이것을 쓴다 (#2159) */
  undated?: Pick<KnowledgeContextBundle, 'promptText' | 'tokenEstimate' | 'serverNoteLines'>;
  /** 시각을 붙이되 undated 의 토큰 안에 맞춘 본문 */
  tight?: Pick<KnowledgeContextBundle, 'promptText' | 'tokenEstimate' | 'serverNoteLines'>;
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

type SearchPage = Awaited<ReturnType<HybridSearchEngine['search']>>;

/** withheld: 이 검색에서 보내지 않는 기억을 뺐다. 게이트가 먼저 뺀 것도 센다 */
function keepSendable(
  memories: HybridSearchResult[],
  page: SearchPage,
  outbound: OutboundFilter | undefined,
): { kept: HybridSearchResult[]; withheld: boolean } {
  if (!outbound) return { kept: memories, withheld: false };
  const kept = outbound(memories);
  return { kept, withheld: kept.length < memories.length || (page.rejection_gate?.withheld ?? 0) > 0 };
}

/**
 * 다음 검색의 limit. 더 넓힐 까닭이 없으면 null.
 * 보내지 않는 기억을 뺐으면 절대 상한까지 한 번에 넓힌다. 두 배씩 넓히면 그때마다 게이트를 부른다.
 * 게이트가 보통 기억을 하나도 통과시키지 못해 결과를 줄였으면 limit 보다 적게 와도 후보가 바닥난 것이 아니다.
 * 앞자리의 첨부 기억 때문에 덜 물었기 때문이고, 넓힌 목록에서는 아래 순위의 보통 기억으로 채워 묻는다 (#1937)
 * 게이트가 GATE_WINDOW 건을 다 묻고 기각했으면 첨부 기억 때문이 아니므로 넓히지 않는다
 */
function nextSearchLimit(page: SearchPage, searchLimit: number, hardCap: number, withheld: boolean): number | null {
  const cap = withheld ? SEARCH_LIMIT_ABSOLUTE_CAP : hardCap;
  const askedCount = (page.gate_item_scores?.length ?? 0) - (page.rejection_gate?.withheld ?? 0);
  const cutByGate =
    withheld &&
    ['not_asked', 'rejected'].includes(page.rejection_gate?.judge_verdict ?? '') &&
    askedCount < GATE_WINDOW;
  // 엔진이 limit보다 적게 반환하면 더 이상 후보가 없음
  const exhausted = page.items.length < searchLimit && !cutByGate;
  if (searchLimit >= cap || exhausted) return null;
  return withheld ? cap : Math.min(searchLimit * 2, cap);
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

function undatedBody(fitted: FittedSummary | undefined): Pick<KnowledgeContextBundle, 'undated'> {
  if (!fitted) return {};
  const { formattedPrompt, tokenEstimate } = renderSummary(fitted.rows, true);
  return { undated: { promptText: formattedPrompt, tokenEstimate, serverNoteLines: fitted.notes } };
}

function tightBody(fitted: FittedSummary | undefined): Pick<KnowledgeContextBundle, 'tight'> {
  if (!fitted) return {};
  const { formattedPrompt, tokenEstimate } = renderSummary(fitted.rows, true, fitted.dates);
  return { tight: { promptText: formattedPrompt, tokenEstimate, serverNoteLines: fitted.notes } };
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
    outbound,
    excludeConsolidationSummaries,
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
    ...(excludeConsolidationSummaries ? { exclude_consolidation_summaries: true as const } : {}),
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
    // 중복 제거보다 먼저 뺀다. 나중이면 첨부 기억이 대표로 뽑힌 자리에서 보통 기억까지 사라진다
    const { kept, withheld } = keepSendable(candidates, searchResult, outbound);

    // #1137: 중복 제거를 루프 안에서 해야 사본이 걷힌 만큼 searchLimit이 확장돼 예산이 굶지 않는다.
    const { unique, excluded: excludedDuplicates } = dedupeByContent(kept);
    memories = unique;
    excludedDuplicateEarly = excludedDuplicates;

    const nextLimit = memories.length >= maxMemories ? null : nextSearchLimit(searchResult, searchLimit, hardCap, withheld);
    if (nextLimit === null) {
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
      serverNoteLines: [],
      contextSummary: '관련 기억 0건',
      query,
      itemFilter,
      rejectionGate: lastRejectionGate,
    };
  }

  const dates = params.showDates
    ? memoryDateLabels(deps.db, memories.slice(0, maxMemories).map((m) => m.id))
    : undefined;

  const renderServerNotes = await params.loadServerNotes?.(memories.slice(0, maxMemories).map((memory) => memory.id));
  const fitted = summarizeWithinBudget(
    hideAttachmentText(deps.db, overlayWorkRecordDisplay(deps.db, memories)),
    tokenBudget,
    maxMemories,
    renderServerNotes,
    dates,
    params.sentenceQuery,
  );
  const { rows: summary, notes: serverNoteLines } = fitted;
  const { formattedPrompt, tokenEstimate } = renderSummary(summary, params.loadServerNotes !== undefined, fitted.dates);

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
    ...undatedBody(fitted.undated),
    ...tightBody(fitted.tight),
    promptText: formattedPrompt,
    itemCount: summary.length,
    memoryIds: summary.map((row) => row.id),
    tokenEstimate,
    serverNoteLines,
    contextSummary,
    query,
    topMemoryId: summary[0]?.id,
    itemFilter,
    rejectionGate: lastRejectionGate,
  };
}
