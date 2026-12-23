import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { initializeDatabase } from '../../../infrastructure/database/sqlite/init.js';
import { hardDeleteMemoryItem } from '../repositories/memory-delete-transitions.js';

let dir: string;
let db: Database.Database;
let other: Database.Database;

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'hard-delete-lock-'));
  const file = path.join(dir, 'memory.db');
  db = await initializeDatabase(file);
  other = new Database(file, { timeout: 0 });
});
afterEach(() => {
  other.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

it('지울 행을 읽는 사이 다른 연결이 쓰려 해도 영구 삭제가 끝난다', () => {
  db.prepare(`INSERT INTO memory_item (id, type, content) VALUES ('m1', 'episodic', '지울 기억')`).run();
  other.exec('CREATE TABLE side (n INTEGER)');
  let otherWrote: boolean | null = null;
  // 삭제가 첫 조회를 하는 바로 그때 다른 연결이 커밋을 시도한다
  db.function('other_connection_writes', () => {
    try {
      other.prepare('INSERT INTO side VALUES (1)').run();
      otherWrote = true;
    } catch {
      otherWrote = false;
    }
    return 1;
  });

  const deleted = hardDeleteMemoryItem(db, 'm1', { reason: '시험', policy: 'manual' } as never, {
    force: true, scope: { sql: ' AND other_connection_writes() = 1', params: [] },
  });

  expect({ deleted, otherWrote }).toEqual({ deleted: true, otherWrote: false });
  expect(db.prepare('SELECT COUNT(*) FROM memory_item').pluck().get()).toBe(0);
});
