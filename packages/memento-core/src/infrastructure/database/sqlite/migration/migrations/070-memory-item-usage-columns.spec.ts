import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { cleanupTestDatabase, setupTestDatabase } from '../../../../../../test/helpers/test-database.js';
import { MemoryItemUsageColumnsMigration } from './070-memory-item-usage-columns.js';

function schemaOf(db: Database.Database): string {
  return (db.prepare(`SELECT sql FROM sqlite_master WHERE name = 'memory_item'`).get() as { sql: string }).sql;
}

describe('070 memory_item usage columns (#1864)', () => {
  it('changes nothing on a database that already has the columns', async () => {
    const db = await setupTestDatabase();
    db.exec(`INSERT INTO memory_item (id, type, content, view_count, cite_count, edit_count)
             VALUES ('m1', 'semantic', 'a', 3, 2, 1)`);
    const before = schemaOf(db);
    const migration = new MemoryItemUsageColumnsMigration();

    await migration.up(db);
    await migration.validateAfter(db);

    expect(schemaOf(db)).toBe(before);
    expect(db.prepare(`SELECT view_count, cite_count, edit_count FROM memory_item WHERE id = 'm1'`).get())
      .toEqual({ view_count: 3, cite_count: 2, edit_count: 1 });
    cleanupTestDatabase(db);
  });

  it('adds the missing columns with default 0 on an old database', async () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE memory_item (id TEXT PRIMARY KEY, type TEXT NOT NULL, content TEXT NOT NULL)`);
    db.exec(`INSERT INTO memory_item (id, type, content) VALUES ('old', 'episodic', 'b')`);
    const migration = new MemoryItemUsageColumnsMigration();

    await migration.up(db);
    await migration.validateAfter(db);

    expect(db.prepare(`SELECT view_count, cite_count, edit_count FROM memory_item WHERE id = 'old'`).get())
      .toEqual({ view_count: 0, cite_count: 0, edit_count: 0 });
    db.close();
  });
});
