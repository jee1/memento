/**
 * 기억 삭제 전이 (#1752)
 *
 * 기억을 지우는 모든 경로(망각 정리, forget, wipe, 자가 치유, 프로젝트 정리)가 이 두 함수만 쓴다.
 * 규칙: 살아 있는 행만 소프트 삭제, 소프트 삭제된 행만 영구 삭제(옵션으로 넓힌다), 바뀐 행에만 이벤트,
 * `deleted_at` 은 늘 채우고 `last_accessed` 는 건드리지 않는다.
 * 소프트 삭제를 되돌리는 undeleteMemoryItem 과 소프트 삭제 목록(#2004)도 여기 둔다(memory_item SQL 동결, #1531).
 * memory 도메인이 forgetting 을 부르는 방향이라 여기(forgetting)에 둔다.
 */

import type Database from 'better-sqlite3';
import { resolveSoftDeleteGracePeriodDays } from '../../../shared/config/index.js';
import { supersedeByActiveTargetSql, tagMatchSql } from '../../../shared/utils/memory-filter-sql.js';
import { markSummariesOfAttachment, memoryCarriesAttachmentText } from '../../../shared/utils/attachment-egress.js';
import { ForgettingEventRepository } from './forgetting-event-repository.js';

/** 삭제 전이가 남기는 망각 이벤트 (memory_forgetting_event) */
export interface MemoryDeleteEvent {
  reason: string;
  policy: string;
  forgetScore?: number | null;
  ttlDays?: number | null;
  metadata?: Record<string, unknown>;
}

/** 호출자 범위 등 추가 WHERE 조건. sql 은 ` AND ...` 로 시작한다. */
export interface MemoryDeleteScope {
  sql: string;
  params: unknown[];
}

const forgettingEvents = new ForgettingEventRepository();

/**
 * 기억 소프트 삭제 (#1752). 기억을 지우는 모든 경로가 이 함수와 hardDeleteMemoryItem 만 쓴다.
 *
 * 살아 있고 핀이 없는 행만 바꾼다. 이미 삭제된 행은 그대로 두어 유예가 다시 시작되지 않는다.
 * `deleted_at` 을 늘 채우고 `last_accessed` 는 건드리지 않는다. 행이 바뀌었을 때만 이벤트를 남긴다.
 */
export function softDeleteMemoryItem(
  db: Database.Database,
  memoryId: string,
  event: MemoryDeleteEvent,
  scope: MemoryDeleteScope = { sql: '', params: [] },
): boolean {
  const deletedAt = new Date().toISOString();
  return db.transaction(() => {
    const { changes } = db
      .prepare(
        `UPDATE memory_item SET is_deleted = 1, deleted_at = ?, pinned = 0
         WHERE id = ? AND COALESCE(is_deleted, 0) = 0 AND COALESCE(pinned, 0) = 0${scope.sql}`,
      )
      .run(deletedAt, memoryId, ...scope.params);
    if (changes === 0) return false;
    forgettingEvents.insert(db, {
      memory_id: memoryId,
      action: 'soft',
      reason: event.reason,
      policy: event.policy,
      forget_score: event.forgetScore ?? null,
      ttl_days: event.ttlDays ?? null,
      metadata_json: JSON.stringify({ deleted_at: deletedAt, ...event.metadata }),
    });
    return true;
  })();
}

export type MemoryUndeleteOutcome =
  | { kind: 'undeleted'; type: string; superseded_by: string | null; hidden_by_supersede: boolean }
  | { kind: 'rejected'; reason: 'not_deleted' | 'purged' | 'not_found' };

/**
 * 소프트 삭제 되살리기 (#2004). 아직 영구 삭제되지 않은 소프트 삭제 행을 살아 있는 행으로 돌린다.
 *
 * 소프트 삭제는 `is_deleted`, `deleted_at` 만 바꾸고(핀은 이미 0 인 행만 고르므로 그대로) FTS, 임베딩, 관계,
 * `superseded_by` 를 두므로 두 칸만 되돌린다. `trg_memory_content_history_purge` 가 지운 옛 본문 이력은 돌아오지 않는다.
 * 되살린 시각을 쓰임(`meta_memory_stats.last_recalled_at`)으로 남겨 다음 망각 정리가 곧바로 다시 고르지 않게 한다.
 * 횟수와 성공, 실패는 건드리지 않는다(MetaMemoryService.recordUse 와 같은 쓰기). 망각 이벤트 `undelete` 를 남긴다.
 * 행이 없으면 영구 삭제 이벤트로 「영구 삭제됨」과 「없는 id」를 가른다.
 */
export function undeleteMemoryItem(
  db: Database.Database,
  memoryId: string,
  event: { actor: string | null },
): MemoryUndeleteOutcome {
  return db.transaction((): MemoryUndeleteOutcome => {
    const { changes } = db
      .prepare(`UPDATE memory_item SET is_deleted = 0, deleted_at = NULL WHERE id = ? AND COALESCE(is_deleted, 0) = 1`)
      .run(memoryId);
    if (changes > 0) {
      db.prepare(
        `INSERT INTO meta_memory_stats (memory_id, last_recalled_at) VALUES (?, ?)
         ON CONFLICT(memory_id) DO UPDATE SET last_recalled_at = excluded.last_recalled_at, updated_at = CURRENT_TIMESTAMP`,
      ).run(memoryId, new Date().toISOString());
      forgettingEvents.insert(db, {
        memory_id: memoryId,
        action: 'undelete',
        reason: 'admin_undelete',
        policy: 'admin',
        metadata_json: JSON.stringify({ actor: event.actor }),
      });
      const row = db
        .prepare(`SELECT m.type, m.superseded_by, ${supersedeByActiveTargetSql('m')} AS hidden FROM memory_item m WHERE m.id = ?`)
        .get(memoryId) as { type: string; superseded_by: string | null; hidden: number };
      return { kind: 'undeleted', type: row.type, superseded_by: row.superseded_by, hidden_by_supersede: row.hidden === 1 };
    }
    if (db.prepare('SELECT 1 FROM memory_item WHERE id = ?').get(memoryId)) {
      return { kind: 'rejected', reason: 'not_deleted' };
    }
    const purged = db
      .prepare(`SELECT 1 FROM memory_forgetting_event WHERE memory_id = ? AND action = 'hard' LIMIT 1`)
      .get(memoryId);
    return { kind: 'rejected', reason: purged ? 'purged' : 'not_found' };
  }).immediate();
}

/**
 * 기억 영구 삭제 (#1752). 기본은 소프트 삭제된 행만 지운다.
 *
 * - `includeLive`: 살아 있는 행도 지운다(사용자가 `forget hard` 로 바로 지울 때). 핀은 여전히 막는다.
 * - `force`: 살아 있는 행과 핀 고정 행도 지운다(관리자 wipe).
 * 행이 지워졌을 때만 이벤트를 남긴다.
 */
export function hardDeleteMemoryItem(
  db: Database.Database,
  memoryId: string,
  event: MemoryDeleteEvent,
  options: { includeLive?: boolean; force?: boolean; scope?: MemoryDeleteScope } = {},
): boolean {
  // 딸린 행은 FK cascade 가 지운다. FK 가 꺼진 연결이면 고아 행이 남으니 지우지 않는다
  if (db.pragma('foreign_keys', { simple: true }) !== 1) {
    throw new Error('hard delete requires PRAGMA foreign_keys = ON');
  }
  const scope = options.scope ?? { sql: '', params: [] };
  const guards = [
    options.force || options.includeLive ? '' : ' AND COALESCE(is_deleted, 0) = 1',
    options.force ? '' : ' AND COALESCE(pinned, 0) = 0',
  ].join('');
  // 읽고 나서 쓰는 트랜잭션이라 쓰기 잠금을 먼저 잡는다. 읽은 뒤에 다른 연결이 커밋하면 기다리지 않고 바로 실패한다
  return db.transaction(() => {
    const target = db.prepare(`SELECT 1 FROM memory_item WHERE id = ?${guards}${scope.sql}`).get(memoryId, ...scope.params);
    if (!target) return false;
    const fromAttachment = memoryCarriesAttachmentText(db, memoryId);
    markSummariesOfAttachment(db, memoryId);
    db.prepare('DELETE FROM memory_item WHERE id = ?').run(memoryId);
    // 이 기억을 읽은 세션의 요약이 나중에 저장되면 삭제 기록으로 첨부 기억이었음을 안다 (#1937)
    const metadata = fromAttachment ? { ...event.metadata, from_attachment: true } : event.metadata;
    forgettingEvents.insert(db, {
      memory_id: memoryId,
      action: 'hard',
      reason: event.reason,
      policy: event.policy,
      forget_score: event.forgetScore ?? null,
      ttl_days: event.ttlDays ?? null,
      metadata_json: metadata ? JSON.stringify(metadata) : null,
    });
    return true;
  }).immediate();
}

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

/** 유예 중인 소프트 삭제 기억 목록 (#2004). 관리자가 되살릴 기억을 고를 때 본다 */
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
