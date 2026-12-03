/**
 * #1940: 자동 적용한 대체 사건을 기간별로 뽑는다. 주간 보고에 붙이는 목록이다.
 * 이후 사람이 복원한 건도 남겨 `restored_at` 으로 보인다. 자동 적용이 틀렸는지 가늠하는 신호다.
 */
import type Database from 'better-sqlite3';
import { getMemoryContentById } from '../repositories/memory-item-repository.js';
import { SUPERSEDE_AUTO_APPLY_ACTOR } from './supersede-apply-service.js';

const PREVIEW_CHARS = 200;
const DEFAULT_LIMIT = 200;

export interface SupersedeAutoAppliedItem {
  event_id: string;
  applied_at: string;
  candidate_id: string | null;
  old_memory_id: string;
  new_memory_id: string;
  memory_type: string | null;
  project_id: string | null;
  rationale: string | null;
  evidence_quote: string | null;
  old_evidence_quote: string | null;
  provider: string | null;
  model: string | null;
  old_content_preview: string;
  new_content_preview: string;
  /** 적용 뒤 같은 쌍을 복원한 가장 이른 시각. 복원이 없으면 null. */
  restored_at: string | null;
}

export interface SupersedeAutoAppliedResult {
  items: SupersedeAutoAppliedItem[];
  total_count: number;
  restored_count: number;
}

export interface QuerySupersedeAutoAppliedInput {
  /** ISO 시각, 포함. */
  from?: string;
  /** ISO 시각, 미포함. */
  to?: string;
  limit?: number;
}

export function querySupersedeAutoApplied(
  db: Database.Database,
  input: QuerySupersedeAutoAppliedInput = {},
): SupersedeAutoAppliedResult {
  const params = {
    actor: SUPERSEDE_AUTO_APPLY_ACTOR,
    from: input.from ?? null,
    to: input.to ?? null,
    limit: input.limit ?? DEFAULT_LIMIT,
  };
  const rows = db
    .prepare(
      `SELECT e.id AS event_id, e.created_at AS applied_at, e.candidate_id, e.old_memory_id, e.new_memory_id,
              c.memory_type, c.project_id, c.rationale, c.evidence_quote, c.old_evidence_quote, c.provider, c.model,
              (SELECT MIN(r.created_at) FROM memory_supersede_event r
                WHERE r.action = 'restored' AND r.old_memory_id = e.old_memory_id
                  AND r.new_memory_id = e.new_memory_id AND r.created_at >= e.created_at) AS restored_at
       FROM memory_supersede_event e
       LEFT JOIN memory_supersede_candidate c ON c.id = e.candidate_id
       WHERE e.action = 'applied' AND e.actor = @actor
         AND (@from IS NULL OR e.created_at >= @from) AND (@to IS NULL OR e.created_at < @to)
       ORDER BY e.created_at DESC, e.id
       LIMIT @limit`,
    )
    .all(params) as Array<Omit<SupersedeAutoAppliedItem, 'old_content_preview' | 'new_content_preview'>>;
  const items = rows.map((row) => ({
    ...row,
    old_content_preview: (getMemoryContentById(db, row.old_memory_id) ?? '').slice(0, PREVIEW_CHARS),
    new_content_preview: (getMemoryContentById(db, row.new_memory_id) ?? '').slice(0, PREVIEW_CHARS),
  }));
  const total = db
    .prepare(
      `SELECT COUNT(*) AS count,
              COALESCE(SUM(EXISTS (
                SELECT 1 FROM memory_supersede_event r
                WHERE r.action = 'restored' AND r.old_memory_id = e.old_memory_id
                  AND r.new_memory_id = e.new_memory_id AND r.created_at >= e.created_at
              )), 0) AS restored
       FROM memory_supersede_event e
       WHERE e.action = 'applied' AND e.actor = @actor
         AND (@from IS NULL OR e.created_at >= @from) AND (@to IS NULL OR e.created_at < @to)`,
    )
    .get({ actor: params.actor, from: params.from, to: params.to }) as { count: number; restored: number };
  return { items, total_count: total.count, restored_count: total.restored };
}
