import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { ConsolidationRestartCacheMigration } from './076-consolidation-restart-cache.js';

describe('076-consolidation-restart-cache', () => {
  it('creates both tables idempotently and drops a vector row with its memory', async () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    db.exec(`CREATE TABLE memory_item (id TEXT PRIMARY KEY); INSERT INTO memory_item (id) VALUES ('m1');`);

    const migration = new ConsolidationRestartCacheMigration();
    await migration.validateBefore(db);
    await migration.up(db);
    await migration.validateAfter(db);
    await migration.up(db);

    db.prepare(`INSERT INTO cluster_judge_score VALUES ('k', 's', 0.5, '2026-12-04T00:00:00.000Z')`).run();
    expect(() => db.prepare(`INSERT INTO cluster_judge_score VALUES ('k', 's', 0.6, 'x')`).run()).toThrow(
      /UNIQUE|PRIMARY KEY/
    );
    db.prepare(`INSERT INTO consolidation_label_free_vector VALUES ('m1', 'k', x'00', 'x')`).run();
    db.prepare(`DELETE FROM memory_item WHERE id = 'm1'`).run();
    expect(db.prepare('SELECT COUNT(*) AS n FROM consolidation_label_free_vector').get()).toEqual({ n: 0 });

    await migration.down(db);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ('cluster_judge_score', 'consolidation_label_free_vector')`).get()).toEqual({ n: 0 });
  });
});
