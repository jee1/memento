import { sha256Hex, type SupersedeVerdict } from './supersede-judge.js';
import type {
  QuerySupersedeCandidatesInput,
  SupersedeCandidateFiltersApplied,
  SupersedeCandidateLifecycleStatus,
} from './supersede-candidate-list.types.js';
import { SUPERSEDE_LIST_DEFAULT_VERDICTS } from './supersede-candidate-list.types.js';
import { supersedeByActiveTargetSql } from '../../../shared/utils/memory-filter-sql.js';

const SUPERSEDE_CONTENT_PREVIEW_CHARS = 200;

/** 읽기 경로 supersedeByActiveTargetSql 과 동일: 살아 있는 target 만 applied (#1638). */
const SUPERSEDE_LIFECYCLE_STATUS_EXPR = `CASE
  WHEN c.dismissed_at IS NOT NULL THEN 'dismissed'
  WHEN ${supersedeByActiveTargetSql('m_old')} AND m_old.superseded_by = c.new_memory_id THEN 'applied'
  WHEN m_old.superseded_by = c.new_memory_id AND COALESCE(m_new.is_deleted, 0) != 0 THEN 'target_deleted'
  WHEN m_old.superseded_by IS NOT NULL AND NOT (${supersedeByActiveTargetSql('m_old')}) THEN 'dangling_pointer'
  WHEN m_old.superseded_by IS NULL AND EXISTS (
    SELECT 1 FROM memory_supersede_event e_applied
    WHERE e_applied.old_memory_id = c.old_memory_id AND e_applied.new_memory_id = c.new_memory_id
      AND e_applied.action = 'applied'
  ) THEN 'restored'
  ELSE 'not_applied'
END`;

/**
 * 포인터가 이 쌍에 살아 있는데 최신 판정이 숨기면 안 된다고 본 쌍(#1943). 사람이 되돌릴지 본다.
 * 「숨김 유지」 결정은 그때의 두 본문 해시에 묶여 있어 본문이 바뀌면 다시 뜬다. SQLite 에 sha256 이 없어
 * 그 비교는 JS 가 한다(keptForCurrentContent, 목록 서비스의 queryRestoreReview). 여기서는 결정을 뺀 기본 조건과 결정 해시들만 고른다.
 */
const RESTORE_REVIEW_BASE_EXPR = `(${supersedeByActiveTargetSql('m_old')} AND m_old.superseded_by = c.new_memory_id
  AND COALESCE(m_old.is_deleted, 0) = 0 AND c.verdict IN ('compatible', 'partial') AND c.dismissed_at IS NULL)`;

const KEPT_HASHES_EXPR = `(SELECT group_concat(k.old_content_sha256 || ':' || COALESCE(k.new_content_sha256, ''), ',')
  FROM memory_supersede_event k
  WHERE k.old_memory_id = c.old_memory_id AND k.new_memory_id = c.new_memory_id AND k.action = 'kept')`;

const FROM_JOIN = `
  FROM memory_supersede_candidate c
  INNER JOIN memory_item m_old ON m_old.id = c.old_memory_id
  INNER JOIN memory_item m_new ON m_new.id = c.new_memory_id
`;

interface BuiltSupersedeListSql {
  whereSql: string;
  params: Record<string, unknown>;
  filtersApplied: SupersedeCandidateFiltersApplied;
}

/** 같은 쌍을 다시 판정했으면(#1943) 최신 판정만 보인다. */
const LATEST_JUDGMENT_FOR_PAIR = `NOT EXISTS (
    SELECT 1 FROM memory_supersede_candidate later
    WHERE later.old_memory_id = c.old_memory_id AND later.new_memory_id = c.new_memory_id
      AND (later.created_at > c.created_at OR (later.created_at = c.created_at AND later.id > c.id))
  )`;

export function buildSupersedeCandidateListSql(input: QuerySupersedeCandidatesInput): BuiltSupersedeListSql {
  const clauses: string[] = [LATEST_JUDGMENT_FOR_PAIR];
  const params: Record<string, unknown> = {};
  const filtersApplied: SupersedeCandidateFiltersApplied = {};

  if (input.verdict !== undefined) {
    clauses.push('c.verdict = @verdict');
    params.verdict = input.verdict;
    filtersApplied.verdict = input.verdict;
  } else {
    // 포인터가 살아 있는 쌍은 판정과 상관없이 보여 되돌릴 길을 남긴다 (#1943).
    clauses.push(
      `(c.verdict IN (${SUPERSEDE_LIST_DEFAULT_VERDICTS.map((_, i) => `@verdict_${i}`).join(', ')}) OR m_old.superseded_by = c.new_memory_id)`,
    );
    SUPERSEDE_LIST_DEFAULT_VERDICTS.forEach((verdict, index) => {
      params[`verdict_${index}`] = verdict;
    });
    filtersApplied.verdict = [...SUPERSEDE_LIST_DEFAULT_VERDICTS];
  }

  if (input.project_id !== undefined) {
    if (input.project_id === null) {
      clauses.push('c.project_id IS NULL');
    } else {
      clauses.push('c.project_id = @project_id');
      params.project_id = input.project_id;
    }
    filtersApplied.project_id = input.project_id;
  }

  if (input.restore_review === true) {
    clauses.push(RESTORE_REVIEW_BASE_EXPR);
    filtersApplied.restore_review = true;
  }

  if (input.lifecycle_status !== undefined) {
    clauses.push(`${SUPERSEDE_LIFECYCLE_STATUS_EXPR} = @lifecycle_status`);
    params.lifecycle_status = input.lifecycle_status;
    filtersApplied.lifecycle_status = input.lifecycle_status;
  } else {
    clauses.push('c.dismissed_at IS NULL');
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  return { whereSql, params, filtersApplied };
}

export function buildSupersedeCandidateCountSql(built: BuiltSupersedeListSql): {
  sql: string;
  params: Record<string, unknown>;
} {
  return {
    sql: `SELECT COUNT(*) AS count ${FROM_JOIN} ${built.whereSql}`,
    params: built.params,
  };
}

export function buildSupersedeCandidateSelectSql(
  built: BuiltSupersedeListSql,
  pagination: { page: number; page_size: number },
): { sql: string; params: Record<string, unknown> } {
  const params = {
    ...built.params,
    limit: pagination.page_size,
    offset: (pagination.page - 1) * pagination.page_size,
  };
  return {
    sql: `SELECT
      c.id,
      c.verdict,
      c.project_id,
      c.memory_type,
      c.old_memory_id,
      c.new_memory_id,
      m_old.superseded_by AS old_superseded_by,
      c.rationale,
      c.evidence_quote,
      c.old_evidence_quote,
      c.provider,
      c.model,
      c.created_at AS judged_at,
      c.dismissed_at,
      m_old.content AS old_content,
      m_new.content AS new_content,
      ${SUPERSEDE_LIFECYCLE_STATUS_EXPR} AS lifecycle_status,
      ${RESTORE_REVIEW_BASE_EXPR} AS restore_review_base,
      ${KEPT_HASHES_EXPR} AS kept_hashes
      ${FROM_JOIN}
      ${built.whereSql}
      ORDER BY c.created_at DESC
      LIMIT @limit OFFSET @offset`,
    params,
  };
}

/** 「숨김 유지」 결정 중 지금 두 본문과 해시가 같은 것이 있으면 true. 본문이 바뀌면 결정은 효력을 잃는다. */
function keptForCurrentContent(row: Record<string, unknown>): boolean {
  if (row.kept_hashes == null) {
    return false;
  }
  const current = `${sha256Hex(String(row.old_content ?? ''))}:${sha256Hex(String(row.new_content ?? ''))}`;
  return String(row.kept_hashes).split(',').includes(current);
}

const nonBlank = (value: unknown): string | null =>
  value == null || String(value).trim() === '' ? null : String(value);

export function mapSupersedeCandidateListRow(
  row: Record<string, unknown>,
  supersedeApplyEnabled: boolean,
): import('./supersede-candidate-list.types.js').SupersedeCandidateListItem {
  const preview = (value: unknown) => String(value ?? '').slice(0, SUPERSEDE_CONTENT_PREVIEW_CHARS);
  return {
    id: String(row.id),
    verdict: row.verdict as SupersedeVerdict,
    lifecycle_status: row.lifecycle_status as SupersedeCandidateLifecycleStatus,
    restore_review: Number(row.restore_review_base) === 1 && !keptForCurrentContent(row),
    old_superseded_by: row.old_superseded_by == null ? null : String(row.old_superseded_by),
    project_id: row.project_id == null ? null : String(row.project_id),
    memory_type: String(row.memory_type),
    old_memory_id: String(row.old_memory_id),
    new_memory_id: String(row.new_memory_id),
    old_content_preview: preview(row.old_content),
    new_content_preview: preview(row.new_content),
    rationale: String(row.rationale),
    evidence_quote: nonBlank(row.evidence_quote),
    old_evidence_quote: nonBlank(row.old_evidence_quote),
    provider: String(row.provider),
    model: String(row.model),
    judged_at: String(row.judged_at),
    dismissed_at: row.dismissed_at == null ? null : String(row.dismissed_at),
    supersede_apply_enabled: supersedeApplyEnabled,
  };
}
