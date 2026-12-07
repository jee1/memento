import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { SupersedeRejudgeV4PartialMigration } from './077-supersede-rejudge-v4-partial.js';

describe('077-supersede-rejudge-v4-partial', () => {
  it('v4 의 미기각 partial 에만 재판정 표시를 남긴다', async () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE memory_supersede_candidate (
      id TEXT PRIMARY KEY, verdict TEXT, prompt_version TEXT, dismissed_at TEXT, rejudge_requested_at TEXT)`);
    const insert = db.prepare('INSERT INTO memory_supersede_candidate VALUES (?, ?, ?, ?, NULL)');
    insert.run('target', 'partial', 'supersede-v4-abc', null);
    insert.run('dismissed', 'partial', 'supersede-v4-abc', '2026-12-07');
    insert.run('confirmed', 'confirmed', 'supersede-v4-abc', null);
    insert.run('v3', 'partial', 'supersede-v3-abc', null);
    insert.run('v5', 'partial', 'supersede-v5-abc', null);

    await new SupersedeRejudgeV4PartialMigration().up(db);

    expect(db.prepare('SELECT id FROM memory_supersede_candidate WHERE rejudge_requested_at IS NOT NULL').all()).toEqual([
      { id: 'target' },
    ]);
  });
});
