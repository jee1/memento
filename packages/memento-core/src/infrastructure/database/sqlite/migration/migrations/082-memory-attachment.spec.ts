import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MemoryAttachmentMigration, memoryAttachmentDdl } from './082-memory-attachment.js';

const OBJECTS = `SELECT type, name FROM sqlite_master WHERE tbl_name IN ('attachment_store_id', 'memory_attachment') AND name NOT LIKE 'sqlite_%' ORDER BY type, name`;

describe('082 memory_attachment (#1937)', () => {
  let db: Database.Database;
  const migration = new MemoryAttachmentMigration();

  beforeEach(() => {
    db = new Database(':memory:');
    db.exec('CREATE TABLE memory_item (id TEXT PRIMARY KEY, is_deleted INTEGER DEFAULT 0)');
    db.exec('CREATE TABLE memento_schema_version (version TEXT PRIMARY KEY)');
  });

  afterEach(() => db.close());

  it('기존 기억은 그대로 두고 빈 표, 색인, 무작위 값 한 줄만 만든다. 트리거는 없다', async () => {
    db.prepare("INSERT INTO memory_item (id) VALUES ('m1')").run();
    await migration.validateBefore(db);
    await migration.up(db);
    await migration.validateAfter(db);

    expect(db.prepare('SELECT COUNT(*) AS n FROM memory_attachment').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT one, id FROM attachment_store_id').all()).toEqual([{ one: 1, id: expect.stringMatching(/^[0-9a-f]{32}$/) }]);
    expect(db.prepare('SELECT id, is_deleted FROM memory_item').all()).toEqual([{ id: 'm1', is_deleted: 0 }]);
    expect(db.prepare(OBJECTS).all()).toEqual([
      { type: 'index', name: 'idx_memory_attachment_sha' },
      { type: 'table', name: 'attachment_store_id' },
      { type: 'table', name: 'memory_attachment' },
    ]);
  });

  it('두 번 올려도 무작위 값이 그대로이고 down 은 표와 버전 기록을 지운다', async () => {
    await migration.up(db);
    const id = db.prepare('SELECT id FROM attachment_store_id').get();
    await migration.up(db);
    expect(db.prepare('SELECT id FROM attachment_store_id').get()).toEqual(id);
    db.prepare("INSERT INTO memento_schema_version (version) VALUES ('82.0')").run();
    await migration.down(db);
    expect(db.prepare(OBJECTS).all()).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM memento_schema_version').get()).toEqual({ n: 0 });
  });

  it('memory_item 이 없으면 올리지 않는다', async () => {
    const empty = new Database(':memory:');
    await expect(migration.validateBefore(empty)).rejects.toThrow(/memory_item/);
    empty.close();
  });

  it('기억을 지워도 행은 그대로 남고, 같은 열쇠는 두 번 못 넣는다', async () => {
    await migration.up(db);
    db.prepare("INSERT INTO memory_item (id) VALUES ('m1'), ('m2')").run();
    const insert = db.prepare(
      `INSERT INTO memory_attachment (id, memory_id, role, source_sha256, sha256, store_folder, media_type, size_bytes, created_at)
       VALUES (?, ?, 'full', ?, ?, 'folder', 'image/png', 1, 'now')`,
    );
    insert.run('a1', 'm1', 'src1', 'sha1');
    insert.run('a2', 'm2', 'src2', 'sha2');
    db.prepare("UPDATE memory_item SET is_deleted = 1 WHERE id = 'm1'").run();
    db.prepare("DELETE FROM memory_item WHERE id = 'm2'").run();
    expect(db.prepare('SELECT id FROM memory_attachment ORDER BY id').all()).toEqual([{ id: 'a1' }, { id: 'a2' }]);
    expect(() => insert.run('a3', 'm1', 'src1', 'sha3')).toThrow(/UNIQUE/);
  });

  it('schema.sql 의 정의가 마이그레이션 DDL 과 같다', () => {
    const schema = readFileSync(join(import.meta.dirname, '..', '..', 'schema.sql'), 'utf8');
    const squash = (s: string) => s.replace(/\s+/g, ' ').trim();
    const start = schema.indexOf('CREATE TABLE IF NOT EXISTS attachment_store_id');
    const end = schema.indexOf('ON memory_attachment (sha256);') + 'ON memory_attachment (sha256);'.length;
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(squash(schema.slice(start, end))).toBe(squash(memoryAttachmentDdl()));
  });
});
