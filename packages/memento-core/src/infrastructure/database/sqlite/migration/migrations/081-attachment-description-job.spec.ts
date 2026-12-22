import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AttachmentDescriptionJobMigration, attachmentDescriptionJobDdl } from './081-attachment-description-job.js';

const OBJECTS = `SELECT type, name FROM sqlite_master WHERE name LIKE '%attachment_description_%' AND name NOT LIKE 'sqlite_%' ORDER BY type, name`;

describe('081 attachment_description_job (#1937)', () => {
  let db: Database.Database;
  const migration = new AttachmentDescriptionJobMigration();

  beforeEach(() => {
    db = new Database(':memory:');
    db.exec('CREATE TABLE memory_item (id TEXT PRIMARY KEY, is_deleted INTEGER DEFAULT 0)');
    db.exec('CREATE TABLE memento_schema_version (version TEXT PRIMARY KEY)');
  });

  afterEach(() => db.close());

  it('기존 기억은 그대로 두고 빈 표 하나, 색인 둘, 트리거 둘을 만든다', async () => {
    db.prepare("INSERT INTO memory_item (id) VALUES ('m1')").run();
    await migration.validateBefore(db);
    await migration.up(db);
    await migration.validateAfter(db);

    expect(db.prepare('SELECT COUNT(*) AS n FROM attachment_description_job').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT id, is_deleted FROM memory_item').all()).toEqual([{ id: 'm1', is_deleted: 0 }]);
    expect(db.prepare(OBJECTS).all()).toEqual([
      { type: 'index', name: 'idx_attachment_description_job_due' },
      { type: 'index', name: 'idx_attachment_description_job_memory' },
      { type: 'table', name: 'attachment_description_job' },
      { type: 'trigger', name: 'trg_attachment_description_job_hard_delete' },
      { type: 'trigger', name: 'trg_attachment_description_job_soft_delete' },
    ]);
  });

  it('모르는 상태는 거절한다', async () => {
    await migration.up(db);
    const insert = db.prepare(
      `INSERT INTO attachment_description_job (id, memory_id, state, next_attempt_at, created_at)
       VALUES (?, ?, ?, 1, 'now')`,
    );
    insert.run('ok', 'm1', 'queued');
    expect(() => insert.run('bad-state', 'm1', 'failed')).toThrow(/CHECK/);
  });

  it('두 번 올려도 오류가 없고 down 은 표와 트리거와 버전 기록을 지운다', async () => {
    await migration.up(db);
    await migration.up(db);
    db.prepare("INSERT INTO memento_schema_version (version) VALUES ('81.0')").run();
    await migration.down(db);
    expect(db.prepare(OBJECTS).all()).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM memento_schema_version').get()).toEqual({ n: 0 });
    db.prepare("UPDATE memory_item SET is_deleted = 1").run();
  });

  it('memory_item 이 없으면 올리지 않는다', async () => {
    const empty = new Database(':memory:');
    await expect(migration.validateBefore(empty)).rejects.toThrow(/memory_item/);
    empty.close();
  });

  it('기억을 지우면 그 기억의 queued, running 행만 cancelled 가 된다', async () => {
    await migration.up(db);
    db.prepare("INSERT INTO memory_item (id) VALUES ('m1'), ('m2')").run();
    const insert = db.prepare(
      `INSERT INTO attachment_description_job (id, memory_id, state, next_attempt_at, created_at)
       VALUES (?, ?, ?, 1, 'now')`,
    );
    insert.run('j1', 'm1', 'queued');
    insert.run('j2', 'm2', 'queued');
    db.prepare("UPDATE memory_item SET is_deleted = 1 WHERE id = 'm1'").run();
    expect(db.prepare('SELECT id, state FROM attachment_description_job ORDER BY id').all()).toEqual([
      { id: 'j1', state: 'cancelled' },
      { id: 'j2', state: 'queued' },
    ]);
    db.prepare("DELETE FROM memory_item WHERE id = 'm2'").run();
    expect(db.prepare('SELECT id, state FROM attachment_description_job ORDER BY id').all()).toEqual([
      { id: 'j1', state: 'cancelled' },
      { id: 'j2', state: 'cancelled' },
    ]);
  });

  it('schema.sql 의 정의가 마이그레이션 DDL 과 같다', () => {
    const schema = readFileSync(join(import.meta.dirname, '..', '..', 'schema.sql'), 'utf8');
    const squash = (s: string) => s.replace(/\s+/g, ' ').trim();
    const start = schema.indexOf('CREATE TABLE IF NOT EXISTS attachment_description_job');
    const lastTrigger = schema.indexOf('CREATE TRIGGER IF NOT EXISTS trg_attachment_description_job_hard_delete');
    const end = schema.indexOf('END;', lastTrigger) + 'END;'.length;
    expect(start).toBeGreaterThan(-1);
    expect(lastTrigger).toBeGreaterThan(start);
    expect(squash(schema.slice(start, end))).toBe(squash(attachmentDescriptionJobDdl()));
  });
});
