/**
 * 유예 중인 소프트 삭제 기억 목록 (#2004). 관리자가 되살릴 기억을 고를 때 본다.
 */

import type Database from 'better-sqlite3';
import { resolveSoftDeleteGracePeriodDays } from '../../../shared/config/index.js';
import { supersedeByActiveTargetSql, tagMatchSql } from '../../../shared/utils/memory-filter-sql.js';

const CONTENT_PREVIEW_CHARS = 200;
/** 망각 정리(sweepExpiredSoftDeletes)가 영구 삭제하지 않는 태그 */
const USER_DIRECTIVE_TAG = 'user-directive';

export interface SoftDeletedMemoryRow {
  id: string;
  type: string;
  deleted_at: string | null;
  /** 이 시각이 지난 뒤 다음 망각 정리가 영구 삭제한다. null: 정리가 지우지 않는 행(user-directive 태그, 삭제 시각 없음) */
  grace_expires_at: string | null;
  content_preview: string;
  /** 되살려도 이 값이 살아 있는 기억을 가리키면 recall 에 나오지 않는다 */
  superseded_by: string | null;
  hidden_by_supersede: boolean;
  /** 가장 최근 소프트 삭제 이벤트. 이벤트 보존 기간이 지나면 null */
  delete_reason: string | null;
  delete_policy: string | null;
  forget_score: number | null;
}

export interface SoftDeletedMemoryPage {
  total: number;
  grace_period_days: number;
  items: SoftDeletedMemoryRow[];
}

export function listSoftDeletedMemories(
  db: Database.Database,
  options: { limit: number; offset: number },
): SoftDeletedMemoryPage {
  const graceDays = resolveSoftDeleteGracePeriodDays();
  const { total } = db
    .prepare(`SELECT COUNT(*) AS total FROM memory_item WHERE COALESCE(is_deleted, 0) = 1`)
    .get() as { total: number };
  const rows = db
    .prepare(
      `SELECT m.id, m.type, m.deleted_at,
              CASE WHEN ${tagMatchSql('m.tags')} THEN NULL
                   ELSE strftime('%Y-%m-%dT%H:%M:%fZ', m.deleted_at, '+' || ? || ' days') END AS grace_expires_at,
              substr(m.content, 1, ?) AS content_preview,
              m.superseded_by,
              ${supersedeByActiveTargetSql('m')} AS hidden_by_supersede,
              e.reason AS delete_reason, e.policy AS delete_policy, e.forget_score
       FROM memory_item m
       LEFT JOIN memory_forgetting_event e ON e.id = (
         SELECT id FROM memory_forgetting_event
         WHERE memory_id = m.id AND action = 'soft'
         ORDER BY created_at DESC LIMIT 1
       )
       WHERE COALESCE(m.is_deleted, 0) = 1
       ORDER BY m.deleted_at DESC, m.id
       LIMIT ? OFFSET ?`,
    )
    .all(USER_DIRECTIVE_TAG, graceDays, CONTENT_PREVIEW_CHARS, options.limit, options.offset) as Array<
    Omit<SoftDeletedMemoryRow, 'hidden_by_supersede'> & { hidden_by_supersede: number }
  >;
  return {
    total,
    grace_period_days: graceDays,
    items: rows.map((row) => ({ ...row, hidden_by_supersede: row.hidden_by_supersede === 1 })),
  };
}
