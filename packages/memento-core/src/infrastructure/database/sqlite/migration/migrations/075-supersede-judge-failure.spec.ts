import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { SupersedeJudgeFailureMigration } from './075-supersede-judge-failure.js';

const INSERT = `INSERT INTO memory_supersede_judge_failure (old_memory_id, new_memory_id, input_hash,
  failure_count, last_reason, last_failed_at) VALUES ('old', 'new', 'h', 1, 'parse_failed', '2026-12-04T00:00:00.000Z')`;

describe('075-supersede-judge-failure', () => {
  it('creates the failure table idempotently and drops rows with their memory', async () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    db.exec(`CREATE TABLE memory_item (id TEXT PRIMARY KEY); INSERT INTO memory_item (id) VALUES ('old'), ('new');`);

    const migration = new SupersedeJudgeFailureMigration();
    await migration.validateBefore(db);
    await migration.up(db);
    await migration.validateAfter(db);
    await migration.up(db);

    db.prepare(INSERT).run();
    expect(() => db.prepare(INSERT).run()).toThrow(/UNIQUE|PRIMARY KEY/);
    db.prepare(`DELETE FROM memory_item WHERE id = 'new'`).run();
    expect(db.prepare('SELECT COUNT(*) AS n FROM memory_supersede_judge_failure').get()).toEqual({ n: 0 });
  });
});
