/**
 * Memory Item Repository (#1094)
 * 기억 항목 기본 CRUD 및 보존 기간 만료/완전 삭제 쿼리
 */

import type Database from 'better-sqlite3';
import { callerMemoryScopeSql, type CallerMemoryScope } from '../../../shared/utils/owned-ids.js';
import { attachmentMemoriesAmong } from '../../../shared/utils/attachment-egress.js';
import { DatabaseUtils } from '../../../shared/utils/database.js';
import { buildMemoryFilterSql, consolidationSummarySql, supersedeByActiveTargetSql, tagMatchSql, SLEEP_CONSOLIDATION_TOOL } from '../../../shared/utils/memory-filter-sql.js';
import { embeddingColumnToNumbers } from '../../../shared/utils/embedding-serialization.js';
import { softDeleteMemoryItem } from '../../forgetting/index.js';
import type { StoredCopyRow } from '../attachment/attachment-store-rows.js';
import { hasDescriptionJobTable, hasTranscriptionJobTable } from '../attachment/attachment-transcription-scope.js';

export interface MemoryItemEntity {
  id: string;
  content: string;
  type: string;
  importance: number;
  pinned: boolean | number;
  is_deleted: boolean | number;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
  owner_id?: string | null;
  project_id?: string | null;
}

export interface ActiveMemoryIdAndContentRow {
  id: string;
  content: string;
}

export interface AnchorMemorySummaryRow {
  id: string;
  content: string;
  type: string;
  importance: number;
  created_at: string;
}

export interface MemoryGraphNodeQueryFilter {
  types?: string[] | null;
  relation_types?: string[] | null;
  min_importance?: number;
  exclude_orphans?: boolean;
  limit: number;
}

export interface MemoryGraphNodeRow {
  id: string;
  content: string;
  type: string;
  importance: number | null;
  created_at: string | null;
  tags: string | null;
  pinned: number | null;
}

export interface MemoryGraphNodeQueryResult {
  totalAvailableNodes: number;
  rawNodes: MemoryGraphNodeRow[];
}

export interface ProjectMemoryStats {
  total: number;
  by_type: Record<string, number>;
  oldest: string | null;
  newest: string | null;
}

export interface ProjectMemoryCleanupCandidateRow {
  id: string;
  content: string;
  type: string;
  created_at: string;
}

export interface MemoryForgettingStatsByTypeRow {
  type: string;
  total_count: number;
  pinned_count: number;
  old_count: number;
}

export interface MemoryCountsByTypeStatsRow {
  total_memories: number;
  working_memories: number;
  episodic_memories: number;
  semantic_memories: number;
  procedural_memories: number;
  pinned_memories: number;
}

export interface MemoryProvenancePreviewRow {
  id: string;
  type: string;
  content_preview: string;
  created_at: string | null;
}

export interface MemoryResourceRow {
  id: string;
  type: string;
  content: string;
  importance: number;
  privacy_scope: string;
  tags: string | null;
  source: string | null;
  created_at: string;
  last_accessed: string | null;
  pinned: number | boolean;
}

/** 본문은 싣지 않는다. 필요한 쌍만 {@link getMemoryContentById} 로 읽는다. */
export interface SupersedeScopeMemoryRow {
  id: string;
  type: string;
  ownerId: string | null;
  projectId: string | null;
  privacyScope: string;
  createdAt: string;
  /** julianday(created_at). created_at 은 ISO 와 공백 형식이 섞여 있어 문자열 비교를 쓰지 않는다. */
  createdJd: number;
  embedding: number[];
  embeddingModel: string | null;
  origin: MemoryOrigin;
  /** 첨부 글을 들었다(관문과 같은 판정). 판정에 보내지 않을 기억을 쌍을 짓기 전에 뺀다 (#1937) */
  holdsAttachment: boolean;
}

/** 누가 만든 기억인가. `{}` 처럼 출처가 없는 옛 기억은 unknown 이다. */
export type MemoryOrigin = 'user' | 'consolidation' | 'unknown';

/** consolidation-repository 처럼 tool 로 요약을 알아본다. 옛 merge_resummarize 요약에는 caller 가 없다. */
function parseMemoryOrigin(originSource: string | null): MemoryOrigin {
  let origin: unknown;
  try {
    origin = JSON.parse(originSource ?? '{}');
  } catch {
    return 'unknown';
  }
  if (origin === null || typeof origin !== 'object') {
    return 'unknown';
  }
  const { tool, caller } = origin as { tool?: unknown; caller?: unknown };
  if (tool === SLEEP_CONSOLIDATION_TOOL) {
    return 'consolidation';
  }
  return caller === 'user' ? 'user' : 'unknown';
}

export function listActiveMemoryIdAndContent(
  db: Database.Database,
): ActiveMemoryIdAndContentRow[] {
  return db
    .prepare('SELECT id, content FROM memory_item WHERE COALESCE(is_deleted, 0) = 0')
    .all() as ActiveMemoryIdAndContentRow[];
}

/** 주어진 id 중 지금 대체된 기억. */
export function findSupersededMemoryIds(db: Database.Database, ids: readonly string[]): Set<string> {
  if (ids.length === 0) {
    return new Set();
  }
  const placeholders = ids.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT mi.id AS id FROM memory_item mi
       WHERE mi.id IN (${placeholders})
         AND ${supersedeByActiveTargetSql('mi')}`,
    )
    .all(...ids) as Array<{ id: string }>;
  return new Set(rows.map((row) => row.id));
}

export interface SupersedeApplyMemoryRow {
  id: string;
  content: string;
  type: string;
  ownerId: string | null;
  projectId: string | null;
  privacyScope: string;
  isDeleted: boolean;
  supersededBy: string | null;
  createdAt: string;
}

export function findSupersedeApplyMemory(
  db: Database.Database,
  id: string,
): SupersedeApplyMemoryRow | undefined {
  const row = db
    .prepare(
      `SELECT id, content, type, owner_id AS ownerId, project_id AS projectId,
              COALESCE(privacy_scope, 'private') AS privacyScope,
              COALESCE(is_deleted, 0) AS isDeleted, superseded_by AS supersededBy, created_at AS createdAt
       FROM memory_item WHERE id = ?`,
    )
    .get(id) as (Omit<SupersedeApplyMemoryRow, 'isDeleted'> & { isDeleted: number }) | undefined;
  return row && { ...row, isDeleted: row.isDeleted !== 0 };
}

/**
 * 자동 적용이 건드릴 수 있는 쌍. 바깥 값이 들어가지 않는 코드 상수라 SQL 에 끼워 넣는다. 후보 c, 옛 기억 o, 새 기억 n 을 묶은 질의에 넣고 @includeEpisodic 을 바인딩한다.
 * 자동 적용 후보와 옛 판 확정의 재판정 대상(#1982)이 함께 써서, 적용할 일이 없는 행에 유료 호출을 쓰지 않는다.
 * episodic 은 같은 일의 다음 단계가 다른 사실이라 켰을 때만 넣는다. 첨부 기억(origin_source.attachments)은
 * 변환 글이 남이 쓴 글이라 어느 쪽이든 뺀다(#1937 4.5). origin_source 는 옛 행에서 JSON 이 아닐 수 있어 json_valid 로 먼저 거른다.
 */
const SUPERSEDE_AUTO_APPLY_PAIR_SQL = `
  o.superseded_by IS NULL AND COALESCE(o.is_deleted, 0) = 0 AND COALESCE(n.is_deleted, 0) = 0
  AND o.owner_id IS c.owner_id AND o.project_id IS c.project_id AND o.type = c.memory_type
  AND n.owner_id IS c.owner_id AND n.project_id IS c.project_id AND n.type = c.memory_type
  AND COALESCE(o.privacy_scope, 'private') = c.privacy_scope AND COALESCE(n.privacy_scope, 'private') = c.privacy_scope
  AND (@includeEpisodic = 1 OR c.memory_type != 'episodic')
  AND CASE WHEN json_valid(o.origin_source) THEN json_type(o.origin_source, '$.attachments') END IS NULL
  AND CASE WHEN json_valid(n.origin_source) THEN json_type(n.origin_source, '$.attachments') END IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM memory_supersede_event e
    WHERE e.action = 'applied' AND e.old_memory_id = c.old_memory_id AND e.new_memory_id = c.new_memory_id
  )`;

/**
 * 자동 적용 후보 id (#1940).
 * 새 기억이 최근인 쌍부터 돌려, 같은 옛 기억에 확정이 여럿이면 가장 최근 값이 포인터를 가진다.
 * 지금 프롬프트 판이 낸 확정만 고른다. 옛 판의 확정은 스캔이 다시 판정한 뒤에 대상이 된다(#1982).
 * 고르지 않은 후보는 그대로 남는다. 나머지 조건(본문 해시, 인용, 순환)은 적용 트랜잭션이 다시 본다.
 */
export function listAutoApplySupersedeCandidateIds(
  db: Database.Database,
  options: { includeEpisodic: boolean; minQuoteChars: number; promptVersion: string },
): string[] {
  return (
    db
      .prepare(
        `SELECT c.id FROM memory_supersede_candidate c
         JOIN memory_item o ON o.id = c.old_memory_id
         JOIN memory_item n ON n.id = c.new_memory_id
         WHERE c.verdict = 'confirmed' AND c.dismissed_at IS NULL AND c.prompt_version = @promptVersion
           AND LENGTH(TRIM(COALESCE(c.evidence_quote, ''))) >= @minQuoteChars
           AND LENGTH(TRIM(COALESCE(c.old_evidence_quote, ''))) >= @minQuoteChars
           AND ${SUPERSEDE_AUTO_APPLY_PAIR_SQL}
           AND NOT EXISTS (
             SELECT 1 FROM memory_supersede_candidate later
             WHERE later.old_memory_id = c.old_memory_id AND later.new_memory_id = c.new_memory_id
               AND (later.created_at > c.created_at OR (later.created_at = c.created_at AND later.id > c.id))
           )
         ORDER BY n.created_at DESC, c.created_at DESC, c.id`,
      )
      .all({ ...options, includeEpisodic: options.includeEpisodic ? 1 : 0 }) as Array<{ id: string }>
  ).map((row) => row.id);
}

/**
 * 고친 판정기로 다시 판정할 옛 판정(#1943). 표시가 있고, 기각되지 않았고, 같은 쌍에 더 나중 판정이 없는 행.
 * 다시 판정한 새 행이 생기면 더는 고르지 않는다.
 * autoApply 를 주면(자동 적용이 켜진 때) 지금 판이 아닌 프롬프트가 낸 미적용 확정 중 자동 적용이 건드릴 쌍도
 * 다시 판정한다 (#1982). 판정할 수 없는 행이 예산 자리를 차지하지 않게
 * 개수는 호출부가 센다.
 */
export function listSupersedeRejudgeRequested(
  db: Database.Database,
  promptVersion: string,
  autoApply: { includeEpisodic: boolean } | null | undefined,
): Array<{
  id: string;
  oldMemoryId: string;
  newMemoryId: string;
  oldContentSha256: string;
  newContentSha256: string;
}> {
  return db
    .prepare(
      `SELECT c.id, c.old_memory_id AS oldMemoryId, c.new_memory_id AS newMemoryId,
              c.old_content_sha256 AS oldContentSha256, c.new_content_sha256 AS newContentSha256
       FROM memory_supersede_candidate c
       WHERE c.dismissed_at IS NULL
         AND (c.rejudge_requested_at IS NOT NULL OR (
           @oldVersions = 1 AND c.verdict = 'confirmed' AND c.prompt_version != @promptVersion
           AND NOT EXISTS (
             SELECT 1 FROM memory_supersede_candidate same
             WHERE same.old_memory_id = c.old_memory_id AND same.new_memory_id = c.new_memory_id
               AND same.old_content_sha256 = c.old_content_sha256 AND same.new_content_sha256 = c.new_content_sha256
               AND same.prompt_version = @promptVersion
           )
           AND EXISTS (
             SELECT 1 FROM memory_item o, memory_item n
             WHERE o.id = c.old_memory_id AND n.id = c.new_memory_id
                 AND ${SUPERSEDE_AUTO_APPLY_PAIR_SQL}
           )
         ))
         AND NOT EXISTS (
           SELECT 1 FROM memory_supersede_candidate later
           WHERE later.old_memory_id = c.old_memory_id AND later.new_memory_id = c.new_memory_id
             AND (later.created_at > c.created_at OR (later.created_at = c.created_at AND later.id > c.id))
         )
       ORDER BY c.created_at DESC, c.id`,
    )
    .all({ promptVersion, oldVersions: autoApply ? 1 : 0, includeEpisodic: autoApply?.includeEpisodic ? 1 : 0 }) as Array<{
    id: string;
    oldMemoryId: string;
    newMemoryId: string;
    oldContentSha256: string;
    newContentSha256: string;
  }>;
}

/** 첨부 기억의 origin_source. memory_injection 이 첨부 줄을 만들 때 쓴다(#1937). attachments 가 든 행만 미리 거른다 */
export function selectAttachmentOriginSources(
  db: Database.Database,
  ids: readonly string[],
): Array<{ id: string; originSource: string }> {
  if (ids.length === 0) return [];
  return db
    .prepare(
      `SELECT id, origin_source AS originSource FROM memory_item
       WHERE id IN (${ids.map(() => '?').join(',')}) AND origin_source LIKE '%"attachments"%'`,
    )
    .all(...ids) as Array<{ id: string; originSource: string }>;
}

export interface MemoryReconfirmScope {
  type: string;
  ownerId: string | null;
  projectId: string | null;
  privacyScope: string;
}

export interface MemoryReconfirmResult {
  memoryId: string;
  numTimes: number;
  lastMentionedAt: string;
}

export interface MemoryReconfirmIncoming {
  tags: readonly string[] | undefined;
  numTimes: number;
  mentionedAt: string;
  importance: number | undefined;
}

export interface ReconfirmableRow {
  id: string;
  content: string;
  tags: string | null;
  num_times: number | null;
  last_mentioned_at: string | null;
  importance: number | null;
}

const RECONFIRM_COLUMNS = 'm.id, m.content, m.tags, m.num_times, m.last_mentioned_at, m.importance';

/** JSON 배열이 아니면 null. 옛 import 가 넣은 다른 꼴의 태그를 덮어쓰지 않게 가른다 */
function parseTagList(raw: string | null | undefined): string[] | null {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((t): t is string => typeof t === 'string') : null;
  } catch {
    return null;
  }
}

function laterIso(a: string | null, b: string): string {
  return a && new Date(a).getTime() > new Date(b).getTime() ? a : b;
}

/**
 * 같은 범위에 본문이 바이트까지 같은 살아 있는 기억이 있으면 그 행(가장 최근 하나)을 다시 확인됨으로 갱신한다 (#1938).
 * num_times 에 들어온 횟수를 더하고, last_mentioned_at 은 기존 값과 들어온 시각 중 늦은 값, 태그는 합집합, 중요도는 둘 중 높은 값.
 * 본문, created_at, 출처, 신뢰도, 임베딩, version 은 그대로다(version 은 expected_version 갱신만 올린다).
 * 대체 포인터가 살아 있는 대상을 가리키는 행은 숨겨진 옛 값이라 제외한다. 찾기는 잠금 없이 하고, 갱신은 같은 조건을 다시 건다. 없으면 null.
 */
export function reconfirmSameContentMemory(
  db: Database.Database,
  scope: MemoryReconfirmScope,
  content: string,
  incoming: MemoryReconfirmIncoming,
): MemoryReconfirmResult | null {
  // 받아쓰거나 그림을 설명하는 중인 기억은 그 사이 본문이 바뀌어 다시 확인됨 대상이 아니다(#1937 spec 19.1 규칙 1, 21.2)
  const notTranscribing = hasTranscriptionJobTable(db)
    ? `AND NOT EXISTS (SELECT 1 FROM attachment_transcription_job tj WHERE tj.memory_id = m.id AND tj.state IN ('queued', 'running'))`
    : '';
  const notDescribing = hasDescriptionJobTable(db)
    ? `AND NOT EXISTS (SELECT 1 FROM attachment_description_job dj WHERE dj.memory_id = m.id AND dj.state IN ('queued', 'running'))`
    : '';
  const row = db
    .prepare(
      `SELECT ${RECONFIRM_COLUMNS}
       FROM memory_item m
       WHERE m.type = ? AND m.owner_id IS ? AND m.project_id IS ? AND m.privacy_scope = ?
         AND m.content = ?
         AND COALESCE(m.is_deleted, 0) = 0
         AND NOT ${supersedeByActiveTargetSql('m')}
         ${notTranscribing}
         ${notDescribing}
       ORDER BY m.created_at DESC
       LIMIT 1`,
    )
    .get(scope.type, scope.ownerId, scope.projectId, scope.privacyScope, content) as ReconfirmableRow | undefined;
  return row ? reconfirmMemoryRow(db, row, incoming) : null;
}

/** 본문에 token 이 든 같은 범위의 살아 있는 기억, 최근 것부터. token 은 FTS 낱말 하나(원본 sha256)다 (#1937 spec 21.2) */
export function findMemoriesWithToken(
  db: Database.Database,
  scope: MemoryReconfirmScope,
  token: string,
): Array<ReconfirmableRow & { origin_source: string | null }> {
  return db
    .prepare(
      `SELECT ${RECONFIRM_COLUMNS}, m.origin_source
       FROM memory_item_fts f JOIN memory_item m ON m.rowid = f.rowid
       WHERE memory_item_fts MATCH ?
         AND m.type = ? AND m.owner_id IS ? AND m.project_id IS ? AND m.privacy_scope = ?
         AND COALESCE(m.is_deleted, 0) = 0
         AND NOT ${supersedeByActiveTargetSql('m')}
       ORDER BY m.created_at DESC`,
    )
    .all(`content : "${token.replaceAll('"', '""')}"`, scope.type, scope.ownerId, scope.projectId, scope.privacyScope) as Array<
    ReconfirmableRow & { origin_source: string | null }
  >;
}

/** 복사본 행 가운데 기억이 없거나 지워진 것의 하위 폴더와 sha256. 대체된 기억은 살아 있는 기억이다 (#1937 spec 10.6) */
export function findDeadAttachmentFiles(db: Database.Database): Array<{ store_folder: string; sha256: string }> {
  return db
    .prepare(
      `SELECT DISTINCT a.store_folder, a.sha256 FROM memory_attachment a LEFT JOIN memory_item m ON m.id = a.memory_id
       WHERE m.id IS NULL OR COALESCE(m.is_deleted, 0) = 1`,
    )
    .all() as Array<{ store_folder: string; sha256: string }>;
}

/** 그 파일을 쓰는 복사본 행 모두와 기억이 살아 있는지 */
export function attachmentRowsOfFile(db: Database.Database, storeFolder: string, sha256: string): Array<{ id: string; media_type: string; alive: boolean }> {
  const rows = db
    .prepare(
      `SELECT a.id, a.media_type, (m.id IS NOT NULL AND COALESCE(m.is_deleted, 0) = 0) AS alive
       FROM memory_attachment a LEFT JOIN memory_item m ON m.id = a.memory_id WHERE a.sha256 = ? AND a.store_folder = ?`,
    )
    .all(sha256, storeFolder) as Array<{ id: string; media_type: string; alive: number }>;
  return rows.map((r) => ({ ...r, alive: r.alive === 1 }));
}

/**
 * 내려받기가 볼 행: 물어본 id 의 행이 먼저, 같은 기억에 같은 원본을 둔 다른 하위 폴더의 행이 뒤따른다(spec 10.7).
 * 기억이 지워졌으면 정리 전이라 행과 파일이 남았어도 빈 목록이다. 없는 id 와 답이 같다
 */
export function downloadableRowsOf(db: Database.Database, attachmentId: string): StoredCopyRow[] {
  return db
    .prepare(
      `SELECT a.* FROM memory_attachment asked
       JOIN memory_item m ON m.id = asked.memory_id
       JOIN memory_attachment a ON a.memory_id = asked.memory_id AND a.source_sha256 = asked.source_sha256 AND a.role = asked.role
       WHERE asked.id = ? AND COALESCE(m.is_deleted, 0) = 0
       ORDER BY a.id <> asked.id, a.rowid`,
    )
    .all(attachmentId) as StoredCopyRow[];
}

/** 다시 확인된 기억의 첨부 기록을 바꾼다(다른 자리로 옮긴 같은 파일의 경로를 더할 때) */
export function writeOriginSource(db: Database.Database, memoryId: string, originSource: string): void {
  db.prepare('UPDATE memory_item SET origin_source = ? WHERE id = ?').run(originSource, memoryId);
}

/** 읽어 둔 행을 다시 확인됨으로 갱신한다. 그 사이 본문이 바뀌었거나 지워졌거나 대체됐으면 null */
export function reconfirmMemoryRow(
  db: Database.Database,
  row: ReconfirmableRow,
  incoming: MemoryReconfirmIncoming,
): MemoryReconfirmResult | null {
  const existingTags = parseTagList(row.tags);
  const tags = existingTags === null || !incoming.tags?.length
    ? row.tags
    : JSON.stringify([...new Set([...existingTags, ...incoming.tags])]);
  const numTimes = (row.num_times ?? 1) + incoming.numTimes;
  const lastMentionedAt = laterIso(row.last_mentioned_at, incoming.mentionedAt);
  const importance = incoming.importance === undefined ? (row.importance ?? 0.5) : Math.max(row.importance ?? 0.5, incoming.importance);
  const changed = db
    .prepare(
      `UPDATE memory_item AS m
       SET num_times = ?, last_mentioned_at = ?, tags = ?, importance = ?
       WHERE m.id = ? AND m.content = ? AND COALESCE(m.is_deleted, 0) = 0 AND NOT ${supersedeByActiveTargetSql('m')}`,
    )
    .run(numTimes, lastMentionedAt, tags, importance, row.id, row.content).changes;
  return changed === 1 ? { memoryId: row.id, numTimes, lastMentionedAt } : null;
}

export interface PartialSupersedeRow {
  oldMemoryId: string;
  newMemoryId: string;
  oldContent: string;
  newContent: string;
  evidenceQuote: string;
  oldEvidenceQuote: string;
}

/**
 * 옛 기억들의 부분 대체 판정 (#1943). 기각되지 않았고, 두 인용이 minQuoteChars 이상이고, 같은 쌍의 최신 판정이며,
 * 두 기억이 살아 있고 범위가 같으며 새 기억이 다른 기억에 대체되지 않은 행. 인용이 지금 본문에 있는지는 호출부가 본다.
 */
export function findPartialSupersedeRows(
  db: Database.Database,
  oldMemoryIds: readonly string[],
): PartialSupersedeRow[] {
  if (oldMemoryIds.length === 0) {
    return [];
  }
  return db
    .prepare(
      `SELECT c.old_memory_id AS oldMemoryId, c.new_memory_id AS newMemoryId, o.content AS oldContent, m.content AS newContent,
              c.evidence_quote AS evidenceQuote, c.old_evidence_quote AS oldEvidenceQuote
       FROM memory_supersede_candidate c
       JOIN memory_item o ON o.id = c.old_memory_id
       JOIN memory_item m ON m.id = c.new_memory_id
       WHERE c.old_memory_id IN (SELECT value FROM json_each(@ids))
         AND c.verdict = 'partial' AND c.dismissed_at IS NULL
         AND c.evidence_quote IS NOT NULL AND c.old_evidence_quote IS NOT NULL
         AND COALESCE(o.is_deleted, 0) = 0 AND COALESCE(m.is_deleted, 0) = 0 AND NOT ${supersedeByActiveTargetSql('m')}
         AND o.owner_id IS m.owner_id AND o.project_id IS m.project_id AND o.type = m.type
         AND COALESCE(o.privacy_scope, 'private') = COALESCE(m.privacy_scope, 'private')
         AND NOT EXISTS (
           SELECT 1 FROM memory_supersede_candidate later
           WHERE later.old_memory_id = c.old_memory_id AND later.new_memory_id = c.new_memory_id
             AND (later.created_at > c.created_at OR (later.created_at = c.created_at AND later.id > c.id))
         )
       ORDER BY c.created_at DESC, c.id DESC`,
    )
    .all({ ids: JSON.stringify(oldMemoryIds) }) as PartialSupersedeRow[];
}

/** CAS: 포인터가 비었고 삭제되지 않은 행만 바꾼다. */
export function compareAndSetSupersededBy(db: Database.Database, oldId: string, newId: string): boolean {
  return (
    db
      .prepare(
        `UPDATE memory_item SET superseded_by = ?
         WHERE id = ? AND superseded_by IS NULL AND COALESCE(is_deleted, 0) = 0`,
      )
      .run(newId, oldId).changes === 1
  );
}

/** CAS: 포인터가 기대한 target 일 때만 지운다. */
export function compareAndClearSupersededBy(
  db: Database.Database,
  oldId: string,
  expectedNewId: string,
): boolean {
  return (
    db
      .prepare('UPDATE memory_item SET superseded_by = NULL WHERE id = ? AND superseded_by = ?')
      .run(oldId, expectedNewId).changes === 1
  );
}

export interface ProcedureSubjectRow {
  id: string;
  type: string;
  content: string;
  steps: string | null;
  ownerId: string | null;
  projectId: string | null;
  originSource: string | null;
  workflowName: string | null;
  skillName: string | null;
}

const PROCEDURE_SUBJECT_COLUMNS = `id, type, content, steps, owner_id AS ownerId, project_id AS projectId,
  origin_source AS originSource, workflow_name AS workflowName, skill_name AS skillName`;

/** #1550: 실행 증거를 붙이거나 채택 게이트가 읽는 활성 기억 한 건. */
export function findActiveProcedureSubject(db: Database.Database, id: string): ProcedureSubjectRow | undefined {
  return db
    .prepare(`SELECT ${PROCEDURE_SUBJECT_COLUMNS} FROM memory_item WHERE id = ? AND COALESCE(is_deleted, 0) = 0`)
    .get(id) as ProcedureSubjectRow | undefined;
}

/** #1550: 시리즈가 지금 제공하는 버전. 지워진 최신 버전은 건너뛴다. 시리즈 id 가 없는 v1 은 자기 id 가 시리즈다. */
export function findServedProceduralVersion(
  db: Database.Database,
  versionSeriesId: string,
): ProcedureSubjectRow | undefined {
  return db
    .prepare(
      `SELECT ${PROCEDURE_SUBJECT_COLUMNS} FROM memory_item
       WHERE type = 'procedural' AND COALESCE(is_deleted, 0) = 0
         AND (version_series_id = ? OR (version_series_id IS NULL AND id = ?))
       ORDER BY COALESCE(version, 1) DESC LIMIT 1`,
    )
    .get(versionSeriesId, versionSeriesId) as ProcedureSubjectRow | undefined;
}

/**
 * 대체 후보 탐색 대상: 삭제되지 않은 semantic/episodic 과 native 임베딩 하나(가장 최근 행).
 * 이미 대체된 기억은 뺀다. 본문은 읽지 않는다 (#1789).
 */
const SUPERSEDE_SCOPE_SQL = `SELECT
         mi.id AS id,
         mi.type AS type,
         mi.owner_id AS ownerId,
         mi.project_id AS projectId,
         COALESCE(mi.privacy_scope, 'private') AS privacyScope,
         mi.created_at AS createdAt,
         julianday(mi.created_at) AS createdJd,
         me.embedding AS embedding,
         me.model AS embeddingModel,
         mi.origin_source AS originSource
       FROM memory_item mi
       LEFT JOIN memory_embedding me
         ON me.memory_id = mi.id
        AND me.projection_type = 'native'
        AND me.id = (
          SELECT MAX(latest.id) FROM memory_embedding latest
          WHERE latest.memory_id = mi.id AND latest.projection_type = 'native'
        )
       WHERE mi.type IN ('semantic', 'episodic')
         AND COALESCE(mi.is_deleted, 0) = 0
         AND NOT ${supersedeByActiveTargetSql('mi')}
         AND julianday(mi.created_at) IS NOT NULL`;

type SupersedeScopeSqlRow = Omit<SupersedeScopeMemoryRow, 'embedding' | 'origin' | 'holdsAttachment'> & {
  embedding: Buffer | null;
  originSource: string | null;
};

function toSupersedeScopeRow({ originSource, ...row }: SupersedeScopeSqlRow, attachmentIds: ReadonlySet<string>): SupersedeScopeMemoryRow | null {
  const embedding = embeddingColumnToNumbers(row.embedding);
  return embedding
    ? { ...row, embedding, origin: parseMemoryOrigin(originSource), holdsAttachment: attachmentIds.has(row.id) }
    : null;
}

/** created_at 이 호출 시점 기준 lookback 안에 있는 탐색 대상. 벡터가 없는 행은 뺀다. */
export function findRecentSupersedeScopeMemories(
  db: Database.Database,
  lookbackDays: number,
): SupersedeScopeMemoryRow[] {
  const rows = db
    .prepare(`${SUPERSEDE_SCOPE_SQL} AND julianday(mi.created_at) >= julianday('now') - ?`)
    .all(lookbackDays) as SupersedeScopeSqlRow[];
  const attachmentIds = attachmentMemoriesAmong(db, rows.map((row) => row.id));
  return rows.flatMap((row) => toSupersedeScopeRow(row, attachmentIds) ?? []);
}

/** #1957: 한 번에 읽는 행 수. 7일 창 2,391쌍에서 한 번에 막히는 시간이 수십 ms(28~45ms)가 되도록 묶음 사이에 이벤트 루프를 내준다. */
const SUPERSEDE_SCOPE_CHUNK = 100;

/**
 * 탐색 대상 전부를 id 순으로 100행씩 읽어 훑고, 묶음 사이에 이벤트 루프를 내준다. 전체를 배열로 올리지 않는다 (#1789).
 * 훑는 동안 쓰기가 끼어도 id 이어받기라 같은 행을 두 번 보지 않는다. 벡터가 없는 기억은 방문하지 않고 개수만 돌려준다.
 */
export async function forEachSupersedeScopeMemory(
  db: Database.Database,
  visit: (row: SupersedeScopeMemoryRow) => void,
  chunkSize = SUPERSEDE_SCOPE_CHUNK,
): Promise<{ withoutEmbedding: number }> {
  const page = db.prepare(`${SUPERSEDE_SCOPE_SQL} AND mi.id > ? ORDER BY mi.id LIMIT ?`);
  let withoutEmbedding = 0;
  let after = '';
  for (;;) {
    const raws = page.all(after, chunkSize) as SupersedeScopeSqlRow[];
    const attachmentIds = attachmentMemoriesAmong(db, raws.map((raw) => raw.id));
    for (const raw of raws) {
      const row = toSupersedeScopeRow(raw, attachmentIds);
      if (row) {
        visit(row);
      } else {
        withoutEmbedding += 1;
      }
    }
    if (raws.length < chunkSize) {
      return { withoutEmbedding };
    }
    after = raws[raws.length - 1]!.id;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/** 행 전체. 자동 병합이 덮기 전의 행을 이력에 남길 때 읽는다 (#1923) */
export function findMemoryItemRowById(db: Database.Database, id: string): Record<string, unknown> | undefined {
  return db.prepare('SELECT * FROM memory_item WHERE id = ?').get(id) as Record<string, unknown> | undefined;
}

export function getMemoryContentById(db: Database.Database, id: string): string | undefined {
  const row = db.prepare('SELECT content FROM memory_item WHERE id = ?').get(id) as { content: string } | undefined;
  return row?.content;
}

/** 연관 기억(#1932) 후보를 읽는 범위. 호출자 토큰 스코프에 요청의 owner_id, project_id 필터를 겹친다. 빈 배열은 그 필터가 없다는 뜻이다 */
export interface RelatedReadScope {
  caller: CallerMemoryScope;
  ownerIds: readonly string[];
  projectIds: readonly string[];
  /** 수면 통합 요약을 후보에서 뺀다. memory_injection 경로만 켠다. */
  excludeConsolidationSummaries?: true;
}

export interface RelatedMemoryRow {
  id: string;
  type: string;
  content: string;
  created_at: string;
}

function relatedScopeSql(scope: RelatedReadScope): { sql: string; params: string[] } {
  const caller = callerMemoryScopeSql(scope.caller);
  const sql = [caller.sql];
  const params = [...caller.params];
  if (scope.ownerIds.length > 0) {
    sql.push(` AND owner_id IN (${scope.ownerIds.map(() => '?').join(',')})`);
    params.push(...scope.ownerIds);
  }
  if (scope.projectIds.length > 0) {
    sql.push(` AND project_id IN (${scope.projectIds.map(() => '?').join(',')})`);
    params.push(...scope.projectIds);
  }
  return { sql: sql.join(''), params };
}

/** 살아 있고 대체되지 않았으며 `scope` 안인 기억의 행. 없거나 범위 밖인 id 는 빠진다 */
export function findCurrentRelatedRows(
  db: Database.Database,
  ids: readonly string[],
  scope: RelatedReadScope,
): RelatedMemoryRow[] {
  if (ids.length === 0) return [];
  const { sql, params } = relatedScopeSql(scope);
  const excludeSummaries = scope.excludeConsolidationSummaries
    ? ` AND NOT (${consolidationSummarySql('mi.')})`
    : '';
  return db
    .prepare(
      `SELECT id, type, content, created_at FROM memory_item mi
       WHERE id IN (${ids.map(() => '?').join(',')})
         AND COALESCE(is_deleted, 0) = 0
         AND NOT ${supersedeByActiveTargetSql('mi')}${sql}${excludeSummaries}`,
    )
    .all(...ids, ...params) as RelatedMemoryRow[];
}

/**
 * 본문에 이슈 번호 `issue`(숫자만)가 나오는 현재 기억 후보를 최근 순으로 `limit` 건. 본문(content 칸) FTS 색인의 접두 질의라
 * `#1932가` 처럼 조사가 붙은 꼴도 잡고 `19320` 같은 거짓 양성도 섞인다. 호출부가 정규식으로 다시 확인한다 (#1932).
 * 본문 전체를 훑는 instr 는 번호 하나에 약 25ms 라 쓰지 않는다(FTS 는 0.2ms).
 */
export function findCurrentRowsMentioningIssue(
  db: Database.Database,
  issue: string,
  scope: RelatedReadScope,
  limit: number,
): RelatedMemoryRow[] {
  if (!/^\d+$/.test(issue)) return [];
  const { sql, params } = relatedScopeSql(scope);
  const match = `content : (${[issue, `이슈${issue}`, `pr${issue}`, `issue${issue}`].map((token) => `"${token}"*`).join(' OR ')})`;
  return db
    .prepare(
      `SELECT mi.id, mi.type, mi.content, mi.created_at FROM memory_item_fts f
       CROSS JOIN memory_item mi ON mi.rowid = f.rowid
       WHERE memory_item_fts MATCH ?
         AND COALESCE(mi.is_deleted, 0) = 0
         AND NOT ${supersedeByActiveTargetSql('mi')}${sql}
       ORDER BY mi.created_at DESC, mi.rowid DESC
       LIMIT ?`,
    )
    .all(match, ...params, limit) as RelatedMemoryRow[];
}

/** 같은 일의 앞 기록을 찾을 때(MEMENTO_MEMORY_LINK) 보는 칸. 본문은 첫 `headChars` 자만 읽는다 */
export interface LinkRow {
  id: string; type: string; head: string; tags: string | null; created_at: string;
  row_no: number; owner_id: string | null; project_id: string | null; privacy_scope: string | null;
}

const LINK_ROW_COLUMNS = `mi.id, mi.type, substr(mi.content, 1, ?) AS head, mi.tags, mi.created_at,
  mi.rowid AS row_no, mi.owner_id, mi.project_id, mi.privacy_scope`;

export function findCurrentLinkRow(
  db: Database.Database,
  id: string,
  scope: CallerMemoryScope,
  headChars: number,
): LinkRow | undefined {
  const caller = callerMemoryScopeSql(scope);
  return db
    .prepare(
      `SELECT ${LINK_ROW_COLUMNS} FROM memory_item mi
       WHERE mi.id = ? AND COALESCE(mi.is_deleted, 0) = 0
         AND NOT ${supersedeByActiveTargetSql('mi')}${caller.sql}`,
    )
    .get(headChars, id, ...caller.params) as LinkRow | undefined;
}

/** `newer` 와 같은 범위의 앞선 episodic 기억 중 본문 앞부분이나 태그에 번호가 나오는 것. 접두 질의에 섞이는 `19320` 과 뒤쪽의 언급은
 * `limit` 을 채우지 않게 GLOB 으로 거른다. `#`, 이슈 같은 표기는 호출부가 확인한다 */
export function findEarlierLinkRowsMentioningIssue(
  db: Database.Database,
  issue: string,
  newer: LinkRow,
  headChars: number,
  limit: number,
): LinkRow[] {
  if (!/^\d+$/.test(issue)) return [];
  const match = `{content tags} : (${[issue, `이슈${issue}`, `pr${issue}`, `issue${issue}`]
    .map((token) => `"${token}"*`).join(' OR ')})`;
  return db
    .prepare(
      `SELECT ${LINK_ROW_COLUMNS} FROM memory_item_fts f
       CROSS JOIN memory_item mi ON mi.rowid = f.rowid
       WHERE memory_item_fts MATCH ?
         AND COALESCE(mi.is_deleted, 0) = 0
         AND NOT ${supersedeByActiveTargetSql('mi')}
         AND mi.type = 'episodic'
         AND mi.owner_id IS ? AND mi.project_id IS ? AND mi.privacy_scope IS ?
         AND (mi.created_at < ? OR (mi.created_at = ? AND mi.rowid < ?))
         AND substr(mi.content, 1, ?) || ' ' || COALESCE(mi.tags, '') || ' ' GLOB ?
       ORDER BY mi.created_at DESC, mi.rowid DESC
       LIMIT ?`,
    )
    .all(headChars, match, newer.owner_id, newer.project_id, newer.privacy_scope,
      newer.created_at, newer.created_at, newer.row_no, headChars, `*${issue}[^0-9]*`, limit) as LinkRow[];
}

export interface LinkTextRow {
  id: string;
  content: string;
  created_at: string;
}

/** 물음에 실을 본문. 읽을 수 있는 짝인지는 부르는 쪽이 먼저 확인한다 */
export function findLinkText(db: Database.Database, id: string): LinkTextRow | undefined {
  return db.prepare('SELECT id, content, created_at FROM memory_item WHERE id = ?').get(id) as LinkTextRow | undefined;
}

export interface RelationEdgeRow {
  source_id: string;
  target_id: string;
  relation_type: string;
  confidence: number;
}

/**
 * `ids` 중 하나에 끝이 닿는 관계(양방향)를 신뢰도 큰 순으로 `limit` 건. 반대쪽 기억이 살아 있고 대체되지 않았으며
 * `scope` 안이고 `skipIds` 밖인 것만 센다. 거르기 전에 자르면 범위 밖 관계가 상한을 채워 범위 안 이웃이 빠진다.
 */
export function findRelationEdgesTouching(
  db: Database.Database,
  ids: readonly string[],
  relationTypes: readonly string[],
  scope: RelatedReadScope,
  skipIds: readonly string[],
  limit: number,
): RelationEdgeRow[] {
  if (ids.length === 0 || relationTypes.length === 0) return [];
  const placeholders = ids.map(() => '?').join(',');
  const { sql, params } = relatedScopeSql(scope);
  const skip = skipIds.length > 0 ? ` AND mi.id NOT IN (${skipIds.map(() => '?').join(',')})` : '';
  return db
    .prepare(
      `SELECT r.source_id, r.target_id, r.relation_type, r.confidence FROM memory_relation r
       JOIN memory_item mi
         ON mi.id = CASE WHEN r.source_id IN (${placeholders}) THEN r.target_id ELSE r.source_id END
       WHERE (r.source_id IN (${placeholders}) OR r.target_id IN (${placeholders}))
         AND r.relation_type IN (${relationTypes.map(() => '?').join(',')})
         AND COALESCE(mi.is_deleted, 0) = 0
         AND NOT ${supersedeByActiveTargetSql('mi')}${sql}${skip}
       ORDER BY r.confidence DESC
       LIMIT ?`,
    )
    .all(...ids, ...ids, ...ids, ...relationTypes, ...params, ...skipIds, limit) as RelationEdgeRow[];
}

export function findAnchorMemorySummaryById(
  db: Database.Database,
  id: string,
  scope: CallerMemoryScope,
): AnchorMemorySummaryRow | undefined {
  const caller = callerMemoryScopeSql(scope);
  return db
    .prepare(
      `SELECT id, content, type, importance, created_at
       FROM memory_item mi
       WHERE mi.id = ? AND COALESCE(mi.is_deleted, 0) = 0
         AND NOT ${supersedeByActiveTargetSql('mi')}${caller.sql}`,
    )
    .get(id, ...caller.params) as AnchorMemorySummaryRow | undefined;
}

export function countActiveMemoryItems(db: Database.Database): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count
       FROM memory_item
       WHERE COALESCE(is_deleted, 0) = 0`,
    )
    .get() as { count?: number } | undefined;
  return Number(row?.count ?? 0);
}

export function queryMemoryGraphNodes(
  db: Database.Database,
  filter: MemoryGraphNodeQueryFilter,
): MemoryGraphNodeQueryResult {
  const minImportance = filter.min_importance ?? 0.0;
  let nodeQuery = `SELECT id, content, type, importance, created_at, tags, pinned FROM memory_item mi WHERE COALESCE(mi.is_deleted, 0) = 0
    AND NOT ${supersedeByActiveTargetSql('mi')}`;
  let countQuery = `SELECT COUNT(*) AS count FROM memory_item mi WHERE COALESCE(mi.is_deleted, 0) = 0
    AND NOT ${supersedeByActiveTargetSql('mi')}`;
  const nodeParams: (string | number)[] = [];
  const countParams: (string | number)[] = [];

  if (filter.types && filter.types.length > 0) {
    const placeholders = filter.types.map(() => '?').join(', ');
    nodeQuery += ` AND type IN (${placeholders})`;
    countQuery += ` AND type IN (${placeholders})`;
    nodeParams.push(...filter.types);
    countParams.push(...filter.types);
  }

  nodeQuery += ` AND COALESCE(importance, 0.5) >= ?`;
  countQuery += ` AND COALESCE(importance, 0.5) >= ?`;
  nodeParams.push(minImportance);
  countParams.push(minImportance);

  const excludeOrphans = filter.exclude_orphans === true;
  if (excludeOrphans) {
    const orphanRelationTypes = filter.relation_types ?? [];
    const typeClause =
      orphanRelationTypes.length > 0
        ? ` AND mr.relation_type IN (${orphanRelationTypes.map(() => '?').join(', ')})`
        : '';
    const existsClause =
      ` AND EXISTS (SELECT 1 FROM memory_relation mr` +
      ` JOIN memory_item m ON m.id = CASE` +
      ` WHEN mr.source_id = mi.id THEN mr.target_id ELSE mr.source_id END` +
      ` WHERE (mr.source_id = mi.id OR mr.target_id = mi.id)` +
      ` AND COALESCE(m.is_deleted, 0) = 0 AND NOT ${supersedeByActiveTargetSql('m')}${typeClause})`;
    nodeQuery += existsClause;
    countQuery += existsClause;
    nodeParams.push(...orphanRelationTypes);
    countParams.push(...orphanRelationTypes);
  }

  nodeQuery += ` ORDER BY COALESCE(importance, 0.5) DESC LIMIT ?`;
  nodeParams.push(filter.limit + 1);

  const countRow = db.prepare(countQuery).get(...countParams) as { count: number } | undefined;
  const totalAvailableNodes = countRow?.count ?? 0;
  const rawNodes = db.prepare(nodeQuery).all(...nodeParams) as MemoryGraphNodeRow[];

  return { totalAvailableNodes, rawNodes };
}

export function queryProjectMemoryStats(
  db: Database.Database,
  projectId: string,
): ProjectMemoryStats {
  const totalRow = db
    .prepare(
      `SELECT COUNT(*) as total
       FROM memory_item
       WHERE project_id = ? AND COALESCE(is_deleted, 0) = 0`,
    )
    .get(projectId) as { total: number };

  const byTypeRows = db
    .prepare(
      `SELECT type, COUNT(*) as count
       FROM memory_item
       WHERE project_id = ? AND COALESCE(is_deleted, 0) = 0
       GROUP BY type`,
    )
    .all(projectId) as Array<{ type: string; count: number }>;

  const dateRangeRow = db
    .prepare(
      `SELECT MIN(created_at) as oldest, MAX(created_at) as newest
       FROM memory_item
       WHERE project_id = ? AND COALESCE(is_deleted, 0) = 0`,
    )
    .get(projectId) as { oldest: string | null; newest: string | null };

  const byType: Record<string, number> = {};
  for (const row of byTypeRows) {
    byType[row.type] = row.count;
  }

  return {
    total: totalRow.total,
    by_type: byType,
    oldest: dateRangeRow.oldest,
    newest: dateRangeRow.newest,
  };
}

export function listProjectMemoryCleanupCandidates(
  db: Database.Database,
  projectId: string,
  types: string[],
  olderThanDays: number,
): ProjectMemoryCleanupCandidateRow[] {
  const placeholders = types.map(() => '?').join(', ');
  return db
    .prepare(
      `SELECT id, content, type, created_at
       FROM memory_item
       WHERE project_id = ? AND type IN (${placeholders})
         AND created_at < datetime('now', '-${olderThanDays} days')
         AND COALESCE(is_deleted, 0) = 0
         AND COALESCE(pinned, 0) = 0
         AND NOT ${tagMatchSql()}`,
    )
    .all(projectId, ...types, 'user-directive') as ProjectMemoryCleanupCandidateRow[];
}

/**
 * 프로젝트의 오래된 기억을 소프트 삭제한다 (#1752). 미리보기(listProjectMemoryCleanupCandidates)와 같은 행이다.
 * 유예 30일 뒤 망각 정리가 영구 삭제한다. 전에는 유예와 이벤트 없이 바로 지웠다.
 */
export function deleteProjectMemoriesOlderThan(
  db: Database.Database,
  projectId: string,
  types: string[],
  olderThanDays: number,
): number {
  const candidates = listProjectMemoryCleanupCandidates(db, projectId, types, olderThanDays);
  return db.transaction(() =>
    candidates.filter((row) =>
      softDeleteMemoryItem(db, row.id, {
        reason: `project_cleanup_older_than_${olderThanDays}d`,
        policy: 'project-cleanup',
      }),
    ).length,
  )();
}

export function queryMemoryForgettingStatsByType(
  db: Database.Database,
): MemoryForgettingStatsByTypeRow[] {
  return db
    .prepare(
      `SELECT
         type,
         COUNT(*) as total_count,
         COUNT(CASE WHEN pinned = TRUE THEN 1 END) as pinned_count,
         COUNT(CASE WHEN created_at < datetime('now', '-30 days') THEN 1 END) as old_count
       FROM memory_item
       GROUP BY type`,
    )
    .all() as MemoryForgettingStatsByTypeRow[];
}

export function queryMemoryCountsByTypeStats(
  db: Database.Database,
): MemoryCountsByTypeStatsRow | undefined {
  return db
    .prepare(
      `SELECT
         COUNT(*) as total_memories,
         COUNT(CASE WHEN type = 'working' THEN 1 END) as working_memories,
         COUNT(CASE WHEN type = 'episodic' THEN 1 END) as episodic_memories,
         COUNT(CASE WHEN type = 'semantic' THEN 1 END) as semantic_memories,
         COUNT(CASE WHEN type = 'procedural' THEN 1 END) as procedural_memories,
         COUNT(CASE WHEN pinned = TRUE THEN 1 END) as pinned_memories
       FROM memory_item`,
    )
    .get() as MemoryCountsByTypeStatsRow | undefined;
}

/** 입력 순서를 지키고 중복 id 는 한 번만 담는다. */
export function findMemoryProvenancePreviews(
  db: Database.Database,
  memoryIds: readonly string[],
): MemoryProvenancePreviewRow[] {
  const uniqueIds = [...new Set(memoryIds)];
  if (uniqueIds.length === 0) {
    return [];
  }

  const stmt = db.prepare(
    `SELECT id, type, substr(content, 1, 240) AS content_preview, created_at
     FROM memory_item
     WHERE id = ?`,
  );
  return uniqueIds.flatMap((id) => {
    const row = stmt.get(id) as MemoryProvenancePreviewRow | undefined;
    return row ? [row] : [];
  });
}

export function listRecentMemoryResourceIds(
  db: Database.Database,
  scope: CallerMemoryScope,
): Array<{ id: string }> {
  const caller = callerMemoryScopeSql(scope);
  const { clauses, params } = buildMemoryFilterSql(undefined, { itemAlias: 'mi' });
  return DatabaseUtils.all(
    db,
    `SELECT id FROM memory_item mi WHERE COALESCE(mi.is_deleted, 0) = 0
      ${clauses.map(clause => `AND ${clause}`).join(' ')}${caller.sql} ORDER BY created_at DESC LIMIT 1000`,
    [...params, ...caller.params],
  ) as Array<{ id: string }>;
}

export function findMemoryResourceRowById(
  db: Database.Database,
  id: string,
  scope: CallerMemoryScope,
  includeSuperseded = false,
): MemoryResourceRow | undefined {
  const caller = callerMemoryScopeSql(scope);
  const { clauses, params } = buildMemoryFilterSql({ include_superseded: includeSuperseded }, { itemAlias: 'mi' });
  return DatabaseUtils.get(
    db,
    `SELECT
       id, type, content, importance, privacy_scope,
       tags, source, created_at, last_accessed, pinned
     FROM memory_item mi
     WHERE id = ? AND COALESCE(mi.is_deleted, 0) = 0
       ${clauses.map(clause => `AND ${clause}`).join(' ')}${caller.sql}`,
    [id, ...params, ...caller.params],
  ) as MemoryResourceRow | undefined;
}


/**
 * 기억 id -> 표시용 시각 글. 시각은 모두 UTC 다.
 * 갱신 시각은 origin_source.timestamp 인데, remember 가 행을 제자리에서 덮어쓸 때마다 다시 써 넣는다.
 * 값은 SQLite 가 다시 포맷하므로 저장된 텍스트가 그대로 출력에 복사되지 않는다.
 */
export function memoryDateLabels(db: Database.Database, ids: readonly string[]): ReadonlyMap<string, string> {
  if (ids.length === 0) return new Map();
  const rows = db
    .prepare(
      `SELECT id,
  strftime('%Y-%m-%d %H:%M', created_at) AS saved,
  strftime('%Y-%m-%d %H:%M', CASE WHEN json_valid(origin_source) THEN
    CASE WHEN json_type(origin_source, '$.timestamp') = 'text' THEN json_extract(origin_source, '$.timestamp') END
  END) AS updated
FROM memory_item WHERE id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(ids)) as Array<{ id: string; saved: string | null; updated: string | null }>;

  const labels = new Map<string, string>();
  for (const row of rows) {
    if (row.saved === null) continue;
    let label = `저장 ${row.saved}Z`;
    if (row.updated !== null && row.updated > row.saved) {
      label += `, 갱신 ${row.updated}Z`;
    }
    labels.set(row.id, label);
  }
  return labels;
}
export class MemoryItemRepository {
  /** Soft-deleted rows included. `scope` limits the lookup to a token-bound caller's owner and project. */
  findById(db: Database.Database, id: string, scope: CallerMemoryScope = {}): MemoryItemEntity | null {
    const caller = callerMemoryScopeSql(scope);
    const row = db
      .prepare(`SELECT * FROM memory_item WHERE id = ?${caller.sql}`)
      .get(id, ...caller.params) as MemoryItemEntity | undefined;
    return row ?? null;
  }

  findExpiredSoftDeleted(db: Database.Database, retentionDays: number, scope: CallerMemoryScope = {}): string[] {
    const caller = callerMemoryScopeSql(scope);
    const rows = db
      .prepare(
        `SELECT id FROM memory_item
          WHERE is_deleted = 1
            AND (? <= 0 OR (deleted_at IS NOT NULL AND julianday('now') - julianday(deleted_at) >= ?))${caller.sql}`,
      )
      .all(retentionDays, retentionDays, ...caller.params) as Array<{ id: string }>;
    return rows.map((r) => r.id);
  }

  countActive(db: Database.Database): number {
    const row = db
      .prepare('SELECT COUNT(*) as count FROM memory_item WHERE is_deleted = 0')
      .get() as { count: number };
    return row.count;
  }

  countSoftDeleted(db: Database.Database): number {
    const row = db
      .prepare('SELECT COUNT(*) as count FROM memory_item WHERE is_deleted = 1')
      .get() as { count: number };
    return row.count;
  }
}
