import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MemoryContentHistoryMigration, memoryContentHistoryDdl } from './072-memory-content-history.js';

describe('072 memory_content_history (#1923)', () => {
  let db: Database.Database;
  const migration = new MemoryContentHistoryMigration();

  beforeEach(async () => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    db.exec('CREATE TABLE memory_item (id TEXT PRIMARY KEY, is_deleted INTEGER DEFAULT 0)');
    db.exec('CREATE TABLE memento_schema_version (version TEXT PRIMARY KEY)');
    await migration.up(db);
  });

  afterEach(() => db.close());

  it('행을 받고 memory_item 이 지워지면 함께 지워진다', () => {
    db.prepare("INSERT INTO memory_item (id) VALUES ('m1')").run();
    db.prepare(
      `INSERT INTO memory_content_history (id, memory_id, reason, content, content_sha256, replaced_by_content_sha256)
       VALUES ('h1', 'm1', 'near_duplicate_merge', 'old', 'a', 'b')`,
    ).run();
    expect(db.prepare('SELECT COUNT(*) AS n FROM memory_content_history').get()).toEqual({ n: 1 });
    db.prepare("DELETE FROM memory_item WHERE id = 'm1'").run();
    expect(db.prepare('SELECT COUNT(*) AS n FROM memory_content_history').get()).toEqual({ n: 0 });
  });

  it('기억을 잊어(is_deleted=1) 지우면 그 이력도 함께 지운다', () => {
    db.prepare("INSERT INTO memory_item (id) VALUES ('m1'), ('m2')").run();
    for (const [h, m] of [['h1', 'm1'], ['h2', 'm2']]) {
      db.prepare(
        `INSERT INTO memory_content_history (id, memory_id, reason, content, content_sha256, replaced_by_content_sha256)
         VALUES (?, ?, 'near_duplicate_merge', 'old', 'a', 'b')`,
      ).run(h, m);
    }
    db.prepare("UPDATE memory_item SET is_deleted = 1 WHERE id = 'm1'").run();
    expect(db.prepare('SELECT memory_id FROM memory_content_history').all()).toEqual([{ memory_id: 'm2' }]);
  });

  it('모르는 reason 은 거절한다', () => {
    db.prepare("INSERT INTO memory_item (id) VALUES ('m1')").run();
    expect(() =>
      db.prepare(
        `INSERT INTO memory_content_history (id, memory_id, reason, content, content_sha256, replaced_by_content_sha256)
         VALUES ('h1', 'm1', 'other', 'old', 'a', 'b')`,
      ).run(),
    ).toThrow();
  });

  it('두 번 올려도 오류가 없고 down 은 표를 지운다', async () => {
    await migration.up(db);
    await migration.validateAfter(db);
    await migration.down(db);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'memory_content_history'").get()).toBeUndefined();
  });

  it('schema.sql 의 정의가 마이그레이션 DDL 과 같다', () => {
    const schema = readFileSync(join(import.meta.dirname, '..', '..', 'schema.sql'), 'utf8');
    const squash = (s: string) => s.replace(/\s+/g, ' ').trim();
    const start = schema.indexOf('CREATE TABLE IF NOT EXISTS memory_content_history');
    const end = schema.indexOf('END;', start) + 'END;'.length;
    expect(start).toBeGreaterThan(-1);
    expect(squash(schema.slice(start, end))).toBe(squash(memoryContentHistoryDdl()));
  });
});
