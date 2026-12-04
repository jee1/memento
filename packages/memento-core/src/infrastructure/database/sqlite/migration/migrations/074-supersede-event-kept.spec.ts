import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { MemorySupersedePointerMigration } from './060-memory-supersede-pointer.js';
import { SupersedeEventKeptMigration } from './074-supersede-event-kept.js';

const INSERT = `INSERT INTO memory_supersede_event (id, action, old_memory_id, new_memory_id, candidate_id, actor, reason,
  old_content_sha256, new_content_sha256, created_at) VALUES (?, ?, 'old', 'new', 'c1', 'session:x', 'r', 'a', 'b', '2026-12-05T00:00:00.000Z')`;

describe('074-supersede-event-kept', () => {
  it('keeps existing events and accepts kept', async () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE memory_item (id TEXT PRIMARY KEY);`);
    await new MemorySupersedePointerMigration().up(db);
    db.prepare(INSERT).run('e1', 'applied');
    expect(() => db.prepare(INSERT).run('e2', 'kept')).toThrow(/CHECK/);

    const migration = new SupersedeEventKeptMigration();
    await migration.validateBefore(db);
    await migration.up(db);
    await migration.validateAfter(db);
    await migration.up(db);

    db.prepare(INSERT).run('e2', 'kept');
    expect(() => db.prepare(INSERT).run('e3', 'erased')).toThrow(/CHECK/);
    expect(db.prepare('SELECT id, action FROM memory_supersede_event ORDER BY id').all()).toEqual([
      { id: 'e1', action: 'applied' },
      { id: 'e2', action: 'kept' },
    ]);
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_memory_supersede_event_old'").get(),
    ).toBeDefined();
  });
});
