/**
 * 복사본 보관의 행 `memory_attachment` (#1937 단계 3, spec 10.4). fs 를 쓰지 않는다. 함수는 모두 동기이고 트랜잭션을 열지 않는다.
 * 기억이 살아 있는지 보는 조인은 memory-item-repository.ts 에 있다.
 */
import type Database from 'better-sqlite3';
import { withSecureDelete } from '../../../shared/utils/secure-delete-section.js';

/** full 은 그대로 복사한 것, reduced 는 줄인 복사본(spec 10.8) */
export type StoredCopyRole = 'full' | 'reduced';

export interface StoredCopyRow {
  /** 서버가 뽑은 무작위 id. 내려받기 주소에 쓴다 */
  id: string;
  memory_id: string;
  role: StoredCopyRole;
  /** 받는 폴더 원본의 sha256 */
  source_sha256: string;
  /** 복사본의 sha256. 파일 이름이다 */
  sha256: string;
  media_type: string;
  size_bytes: number;
  created_at: string;
}

export function hasStoreTable(db: Database.Database): boolean {
  return db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_attachment'`).get() !== undefined;
}

export function countStoredRows(db: Database.Database): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM memory_attachment').get() as { n: number }).n;
}

/** 같은 바이트의 행이 이미 있으면 그 행의 종류. 판별 표가 바뀌어도 같은 바이트가 두 이름으로 남지 않게 한다(spec 10.3) */
export function storedMediaTypeOf(db: Database.Database, sha256: string): string | null {
  const row = db.prepare('SELECT media_type FROM memory_attachment WHERE sha256 = ? ORDER BY rowid LIMIT 1').get(sha256) as
    | { media_type: string }
    | undefined;
  return row?.media_type ?? null;
}

export function storedShas(db: Database.Database): Set<string> {
  const rows = db.prepare('SELECT DISTINCT sha256 FROM memory_attachment').all() as Array<{ sha256: string }>;
  return new Set(rows.map((r) => r.sha256));
}

/** 같은 기억에 같은 원본이 이미 있으면 그대로 둔다. 쪽이 갈라지며 옮겨진 옛 칸도 0 으로 쓰게 secure_delete 구간 안에서 넣는다 */
export function insertStoredRow(db: Database.Database, row: StoredCopyRow): void {
  withSecureDelete(db, () =>
    db
      .prepare(
        `INSERT INTO memory_attachment (id, memory_id, role, source_sha256, sha256, media_type, size_bytes, created_at)
         VALUES (@id, @memory_id, @role, @source_sha256, @sha256, @media_type, @size_bytes, @created_at)
         ON CONFLICT DO NOTHING`,
      )
      .run(row),
  );
}

export function deleteStoredRows(db: Database.Database, ids: readonly string[]): void {
  withSecureDelete(db, () => db.prepare('DELETE FROM memory_attachment WHERE id IN (SELECT value FROM json_each(?))').run(JSON.stringify(ids)));
}

/** 지운 기억에 아직 남은 행의 수. wipe_memory 응답이 「지우지 못함」 을 알리는 데 쓴다 */
export function countStoredRowsOf(db: Database.Database, memoryIds: readonly string[]): number {
  const row = db
    .prepare('SELECT COUNT(*) AS n FROM memory_attachment WHERE memory_id IN (SELECT value FROM json_each(?))')
    .get(JSON.stringify(memoryIds)) as { n: number };
  return row.n;
}
