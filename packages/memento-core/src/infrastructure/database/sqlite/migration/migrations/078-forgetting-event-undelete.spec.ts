import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { MemoryForgettingEventMigration } from './037-memory-forgetting-event.js';
import { ForgettingEventUndeleteMigration } from './078-forgetting-event-undelete.js';

const INSERT = `INSERT INTO memory_forgetting_event (id, memory_id, action, reason, policy, created_at)
  VALUES (?, 'm1', ?, 'r', 'p', '2026-12-09T00:00:00.000Z')`;

describe('078-forgetting-event-undelete', () => {
  it('keeps existing events and accepts undelete', async () => {
    const db = new Database(':memory:');
    await new MemoryForgettingEventMigration().up(db);
    db.prepare(INSERT).run('e1', 'soft');
    expect(() => db.prepare(INSERT).run('e2', 'undelete')).toThrow(/CHECK/);

    const migration = new ForgettingEventUndeleteMigration();
    await migration.validateBefore(db);
    await migration.up(db);
    await migration.validateAfter(db);
    await migration.up(db);

    db.prepare(INSERT).run('e2', 'undelete');
    expect(() => db.prepare(INSERT).run('e3', 'erased')).toThrow(/CHECK/);
    expect(db.prepare('SELECT id, action FROM memory_forgetting_event ORDER BY id').all()).toEqual([
      { id: 'e1', action: 'soft' },
      { id: 'e2', action: 'undelete' },
    ]);
    expect(
      db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_memory_forgetting_event_%'").get(),
    ).toEqual({ n: 3 });
  });
});
