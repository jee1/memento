/**
 * remember write-path near-duplicate detection (Issue #730, #997)
 */

import type Database from 'better-sqlite3';
import type { MemoryTypeRequest } from '../../../shared/types/memory.types.js';
import { mementoConfig } from '../../../shared/config/index.js';
import { hideAttachmentText } from '../attachment/attachment-auto-text.js';
import { createMergeJudge, type MergeJudgement, type MergeJudgeThresholds } from './remember-merge-judge.js';
import { DatabaseUtils } from '../../../shared/utils/database.js';
import { getVectorSearchEngine } from '../../search/index.js';
import type { ToolContext } from '../../../tools/types.js';
import type { RememberToolHost } from './remember-tool-host.js';
import type { ProceduralMemoryItem } from './remember-tool-types.js';
import type { RememberParams } from './remember-tool-schema.js';
import {
  relatedMemoriesLimit,
  summarizeForRelated,
  type RelatedMemories,
  type RelatedMemory,
} from '../related/related-memories.js';
import { toNfc } from '../../../shared/utils/unicode-nfc.js';
import { callerMemoryScopeSql, type CallerMemoryScope } from '../../../shared/utils/owned-ids.js';

/** 저장 때 근접 중복 검색이 보는 벡터 후보 수. 대체 후보 스캔의 같은 대상 후보도 이 범위에서 찾는다 (#1939) */
export const NEAR_DUP_VECTOR_LIMIT = 8;

export interface NearDuplicateCandidate {
  id: string;
  similarity: number;
  lexical_overlap: number;
}

export interface SimilarityWarning {
  count: number;
  similar_ids: string[];
  candidates: NearDuplicateCandidate[];
  suggestion?: 'incremental';
  action?: 'warned' | 'merged' | 'rejected';
  truncated?: boolean;
}

export interface NearDuplicateSearchResult {
  candidates: NearDuplicateCandidate[];
  truncated: boolean;
  /** 후보 id 별 본문. 병합 판정이 쓴다. 이미 읽은 값이라 조회가 늘지 않는다 */
  contents: Map<string, string>;
  /** 저장할 글의 벡터. 벡터를 만들지 못했으면 없다 */
  queryVector?: { embedding: number[]; provider: string };
}

export function buildRelatedMemories(
  candidates: NearDuplicateCandidate[],
  previews: Map<string, string>,
  options: { type: MemoryTypeRequest; excludeId: string | null; max: number; note: string },
): RelatedMemories | undefined {
  const items: RelatedMemory[] = [];
  for (const candidate of candidates) {
    if (items.length >= options.max) break;
    if (candidate.id === options.excludeId) continue;
    const summary = previews.get(candidate.id);
    if (!summary) continue;
    items.push({ memory_id: candidate.id, type: options.type, summary });
  }
  return items.length > 0 ? { note: options.note, items } : undefined;
}

/**
 * related_memories 요약을 만든다. 이미 읽은 후보 본문(contents)에서 만들어 조회가 늘지 않는다.
 * 응답에 쓰이는 건 상위 N건뿐이고 병합 대상 한 건이 빠질 수 있어 하나 더 만든다. 읽기가 막힌 호출자에는 만들지 않는다 (#1920)
 */
export function buildRelatedPreviews(
  candidates: NearDuplicateCandidate[],
  contents: Map<string, string>,
  context: Pick<ToolContext, 'canReadMemories' | 'db'>,
): Map<string, string> {
  const previews = new Map<string, string>();
  const max = relatedMemoriesLimit(context, mementoConfig.rememberRelatedMax);
  if (max <= 0) return previews;
  const shown = candidates.slice(0, max + 1).map(({ id }) => ({ id, content: contents.get(id) ?? '' }));
  for (const { id, content } of hideAttachmentText(context.db, shown)) {
    previews.set(id, summarizeForRelated(content, mementoConfig.rememberRelatedSummaryChars));
  }
  return previews;
}

const NEAR_DUP_MERGE_TYPES = new Set<MemoryTypeRequest>(['working', 'episodic', 'semantic']);

export function isNearDupMergeType(type: MemoryTypeRequest): boolean {
  return NEAR_DUP_MERGE_TYPES.has(type);
}

// NFC 로 들어온 새 글과 NFD 로 저장된 옛 후보도 같은 3-gram 으로 세도록 맞춘다 (#2026)
function normalizeForLexicalOverlap(text: string): string {
  return toNfc(text).toLowerCase().replace(/\s+/g, ' ').trim();
}

function char3grams(text: string): Set<string> {
  const grams = new Set<string>();
  for (let i = 0; i <= text.length - 3; i++) {
    grams.add(text.slice(i, i + 3));
  }
  return grams;
}

/** char 3-gram Jaccard (공백 정규화 + lowercase) */
export function lexicalOverlap(a: string, b: string): number {
  const normalizedA = normalizeForLexicalOverlap(a);
  const normalizedB = normalizeForLexicalOverlap(b);
  if (normalizedA.length < 3 || normalizedB.length < 3) {
    return 0;
  }

  const gramsA = char3grams(normalizedA);
  const gramsB = char3grams(normalizedB);
  let intersection = 0;
  for (const gram of gramsA) {
    if (gramsB.has(gram)) {
      intersection++;
    }
  }

  const union = gramsA.size + gramsB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export interface MergeTarget {
  candidate: NearDuplicateCandidate;
  judgement: MergeJudgement;
}

/**
 * 후보를 벡터 순서대로 보며 사실 단위 판정을 통과한 첫 후보를 병합 대상으로 고른다 (#1923).
 * judged 는 대상이 없을 때 telemetry 에 남길 첫 후보의 판정값이다.
 */
export function selectMergeTarget(
  candidates: NearDuplicateCandidate[],
  contents: Map<string, string>,
  newContent: string,
  thresholds: MergeJudgeThresholds,
): { target: MergeTarget | null; judged: MergeJudgement | null } {
  let judged: MergeJudgement | null = null;
  const judge = createMergeJudge(newContent, thresholds);
  for (const candidate of candidates) {
    const oldContent = contents.get(candidate.id);
    if (oldContent === undefined) continue;
    const judgement = judge(oldContent);
    judged ??= judgement;
    if (judgement.accept) return { target: { candidate, judgement }, judged: judgement };
  }
  return { target: null, judged };
}

export function buildSimilarityWarningFromCandidates(
  candidates: NearDuplicateCandidate[],
  action?: SimilarityWarning['action'],
  options?: {
    /** 사실 단위 판정을 통과한 병합 대상. 있을 때만 incremental 힌트를 준다 */
    mergeTargetId?: string | null;
    truncated?: boolean;
  },
): SimilarityWarning | undefined {
  if (candidates.length === 0) {
    return undefined;
  }

  return {
    count: candidates.length,
    similar_ids: candidates.map((c) => c.id),
    candidates,
    ...(options?.mergeTargetId ? { suggestion: 'incremental' } : {}),
    ...(action ? { action } : {}),
    ...(options?.truncated ? { truncated: true } : {}),
  };
}

function scopeMatchesHit(
  scope: { ownerId: string | null; projectId: string | null },
  hit: { owner_id?: string | null; project_id?: string | null },
): boolean {
  // Prefer hit metadata from KNN JOIN (no per-hit SELECT). null≡null.
  return String(hit.owner_id ?? '') === String(scope.ownerId ?? '')
    && String(hit.project_id ?? '') === String(scope.projectId ?? '');
}

async function loadCandidateContents(
  db: Database.Database,
  ids: string[],
  host?: RememberToolHost,
): Promise<Map<string, string> | null> {
  if (ids.length === 0) {
    return new Map();
  }

  try {
    const placeholders = ids.map(() => '?').join(', ');
    const rows = DatabaseUtils.all(
      db,
      `SELECT id, content FROM memory_item WHERE id IN (${placeholders}) AND COALESCE(is_deleted, 0) = 0`,
      ids,
    ) as Array<{ id: string; content: string }>;

    return new Map(rows.map((row) => [row.id, row.content]));
  } catch (error) {
    host?.logWarning('near-dup candidate content lookup failed (fail-open)', {
      error: error instanceof Error ? error.message : String(error),
      candidate_count: ids.length,
    });
    return null;
  }
}

export async function findNearDuplicateCandidates(
  db: Database.Database,
  content: string,
  scope: { type: MemoryTypeRequest; ownerId: string | null; projectId: string | null },
  threshold: number,
  context: ToolContext,
  host?: RememberToolHost,
): Promise<NearDuplicateSearchResult> {
  try {
    const embSvc = context.services.embeddingService;
    if (!embSvc?.isAvailable()) {
      return { candidates: [], truncated: false, contents: new Map() };
    }

    const vecEng = context.services.vectorSearchEngine ?? getVectorSearchEngine();
    vecEng.initialize(db);
    const unified = embSvc.getUnifiedEmbeddingService();
    const qEmb = await unified.generateEmbedding(content);
    if (!qEmb?.embedding || !Array.isArray(qEmb.embedding)) {
      return { candidates: [], truncated: false, contents: new Map() };
    }

    const prov = unified.getCurrentProviderName() ?? 'tfidf';
    const queryVector = { embedding: qEmb.embedding, provider: prov };
    const hits = await vecEng.search(
      qEmb.embedding,
      {
        limit: NEAR_DUP_VECTOR_LIMIT,
        threshold,
        types: [scope.type],
        ...(scope.ownerId ? { owner_id: scope.ownerId } : {}),
        ...(scope.projectId ? { project_id: scope.projectId } : {}),
      },
      prov,
    );

    const truncated = hits.length >= NEAR_DUP_VECTOR_LIMIT;
    const scopedHits = hits.filter((hit) => hit.similarity >= threshold && scopeMatchesHit(scope, hit));
    if (scopedHits.length === 0) {
      return { candidates: [], truncated, contents: new Map(), queryVector };
    }

    const contentById = await loadCandidateContents(db, scopedHits.map((hit) => hit.memory_id), host);
    if (!contentById) {
      return { candidates: [], truncated, contents: new Map(), queryVector };
    }

    const lexicalFloor = mementoConfig.rememberDedupLexicalFloor;
    const candidates = scopedHits
      .map((hit) => {
        const candidateContent = contentById.get(hit.memory_id) ?? '';
        const overlap = lexicalOverlap(content, candidateContent);
        return {
          id: hit.memory_id,
          similarity: hit.similarity,
          lexical_overlap: overlap,
        };
      })
      .filter((candidate) => lexicalFloor === 0 || candidate.lexical_overlap >= lexicalFloor);

    return { candidates, truncated, contents: new Map(candidates.map((c) => [c.id, contentById.get(c.id) ?? ''])), queryVector };
  } catch (error) {
    host?.logWarning('near-dup candidate search failed (fail-open)', {
      error: error instanceof Error ? error.message : String(error),
      type: scope.type,
    });
    return { candidates: [], truncated: false, contents: new Map() };
  }
}

/** `scope` 밖의 기억은 없는 기억과 같이 null 이다. 묶이지 않은 호출은 빈 범위를 넘긴다. */
export async function loadMemoryItemById(
  db: Database.Database,
  memoryId: string,
  host: RememberToolHost,
  scope: CallerMemoryScope = {},
): Promise<(ProceduralMemoryItem & { owner_id: string | null; project_id: string | null }) | null> {
  const inScope = callerMemoryScopeSql(scope);
  try {
    const row = await DatabaseUtils.get(db, `
      SELECT
        id, type, content, importance, privacy_scope,
        created_at, last_accessed, pinned, tags, source,
        task_goal, steps, reflection_notes,
        workflow_name, skill_name, trigger_conditions,
        recall_count, last_accessed_at,
        version, version_series_id, num_times,
        owner_id, project_id
      FROM memory_item
      WHERE id = ? AND (COALESCE(is_deleted, 0) = 0)${inScope.sql}
    `, [memoryId, ...inScope.params]);

    if (!row) {
      return null;
    }

    const r = row as Record<string, unknown>;
    return {
      id: r.id as string,
      type: r.type as ProceduralMemoryItem['type'],
      content: r.content as string,
      importance: r.importance as number,
      privacy_scope: r.privacy_scope as ProceduralMemoryItem['privacy_scope'],
      created_at: new Date(r.created_at as string),
      last_accessed: r.last_accessed ? new Date(r.last_accessed as string) : undefined,
      pinned: Boolean(r.pinned),
      tags: r.tags ? JSON.parse(r.tags as string) : undefined,
      source: (r.source as string | null) || undefined,
      task_goal: r.task_goal as string | undefined,
      steps: r.steps as string | undefined,
      reflection_notes: r.reflection_notes as string | undefined,
      workflow_name: r.workflow_name as string | undefined,
      skill_name: r.skill_name as string | undefined,
      trigger_conditions: r.trigger_conditions as string | undefined,
      recall_count: r.recall_count as number | undefined,
      last_accessed_at: r.last_accessed_at != null
        ? new Date(r.last_accessed_at as string)
        : undefined,
      version: r.version as number | undefined,
      version_series_id: r.version_series_id as string | undefined,
      num_times: r.num_times as number | undefined,
      owner_id: (r.owner_id as string | null) ?? null,
      project_id: (r.project_id as string | null) ?? null,
    } as ProceduralMemoryItem & { owner_id: string | null; project_id: string | null };
  } catch (error) {
    host.logWarning('memory_item 조회 실패', {
      memory_id: memoryId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/** near-dup incremental merge용 params 보정 (Assumptions §6) */
export function applyNearDupMergeInputs(
  params: RememberParams,
  numTimes: number,
  existing: ProceduralMemoryItem,
  type: MemoryTypeRequest,
  importanceGiven = true,
): { params: RememberParams; numTimes: number; existing: ProceduralMemoryItem } {
  const requestImportance = importanceGiven ? (params.importance ?? 0.5) : existing.importance;
  const tagSet = new Set<string>([...(existing.tags ?? []), ...(params.tags ?? [])]);
  const mergedTags = tagSet.size > 0 ? [...tagSet] : undefined;
  const mergedNumTimes = type === 'semantic'
    ? (existing.num_times ?? 1) + 1
    : numTimes;

  return {
    params: {
      ...params,
      importance: Math.max(existing.importance, requestImportance),
      ...(mergedTags ? { tags: mergedTags } : {}),
    },
    numTimes: mergedNumTimes,
    existing: {
      ...existing,
      last_accessed_at: new Date(),
    },
  };
}
