/**
 * memory_item 행이 지켜야 하는 불변식 가운데 데이터 마이그레이션이 만든 것 (#1872).
 * 마이그레이션(표 전체)과 memory:import(가져온 행)가 같은 함수를 쓴다. import 는 번호 마이그레이션을
 * 거치지 않으므로, 옛 export 의 행이 이미 보정된 대상 DB 에 보정 전 상태로 들어오지 않게 한다.
 *
 * ids 를 주면 그 행만(기본 키 인덱스를 탄다), 주지 않으면 표 전체를 고친다. 둘 다 멱등이다.
 */
import type Database from 'better-sqlite3';

type Sql = { all: string; scoped: string };

const TIMESTAMP_SQL: Record<'created_at' | 'last_accessed_at', Sql> = {
  created_at: {
    all: `UPDATE memory_item SET created_at = strftime('%Y-%m-%dT%H:%M:%fZ', created_at)
           WHERE created_at LIKE '% %' AND strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS NOT NULL`,
    scoped: `UPDATE memory_item SET created_at = strftime('%Y-%m-%dT%H:%M:%fZ', created_at)
           WHERE id IN (SELECT value FROM json_each(?))
             AND created_at LIKE '% %' AND strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS NOT NULL`,
  },
  last_accessed_at: {
    all: `UPDATE memory_item SET last_accessed_at = strftime('%Y-%m-%dT%H:%M:%fZ', last_accessed_at)
           WHERE last_accessed_at LIKE '% %' AND strftime('%Y-%m-%dT%H:%M:%fZ', last_accessed_at) IS NOT NULL`,
    scoped: `UPDATE memory_item SET last_accessed_at = strftime('%Y-%m-%dT%H:%M:%fZ', last_accessed_at)
           WHERE id IN (SELECT value FROM json_each(?))
             AND last_accessed_at LIKE '% %' AND strftime('%Y-%m-%dT%H:%M:%fZ', last_accessed_at) IS NOT NULL`,
  },
};

const DELETED_AT_SQL: Sql = {
  all: `UPDATE memory_item SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE COALESCE(is_deleted, 0) = 1 AND (deleted_at IS NULL OR deleted_at = '')`,
  scoped: `UPDATE memory_item SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id IN (SELECT value FROM json_each(?))
           AND COALESCE(is_deleted, 0) = 1 AND (deleted_at IS NULL OR deleted_at = '')`,
};

const UNPIN_DELETED_SQL: Sql = {
  all: `UPDATE memory_item SET pinned = 0 WHERE COALESCE(is_deleted, 0) = 1 AND COALESCE(pinned, 0) = 1`,
  scoped: `UPDATE memory_item SET pinned = 0
         WHERE id IN (SELECT value FROM json_each(?)) AND COALESCE(is_deleted, 0) = 1 AND COALESCE(pinned, 0) = 1`,
};

function run(db: Database.Database, sql: Sql, ids: readonly string[] | undefined): number {
  return ids === undefined ? db.prepare(sql.all).run().changes : db.prepare(sql.scoped).run(JSON.stringify(ids)).changes;
}

/** 마이그레이션 047: `created_at`, `last_accessed_at` 을 공백 형식에서 ISO-8601 UTC 로 바꾼다. @returns 바뀐 행 수 */
export function normalizeMemoryItemTimestamps(
  db: Database.Database,
  ids?: readonly string[],
): { createdAt: number; lastAccessedAt: number } {
  return {
    createdAt: run(db, TIMESTAMP_SQL.created_at, ids),
    lastAccessedAt: run(db, TIMESTAMP_SQL.last_accessed_at, ids),
  };
}

/**
 * 마이그레이션 068: 소프트 삭제됐는데 `deleted_at` 이 빈 행에 지금을 삭제 시각으로 채우고,
 * 삭제된 행의 핀을 푼다. 유예 뒤 정리는 `deleted_at` 이 있고 핀이 없는 행만 지운다.
 * @returns 바뀐 행 수
 */
export function backfillSoftDeletedRows(
  db: Database.Database,
  ids?: readonly string[],
): { deletedAt: number; unpinned: number } {
  return { deletedAt: run(db, DELETED_AT_SQL, ids), unpinned: run(db, UNPIN_DELETED_SQL, ids) };
}
