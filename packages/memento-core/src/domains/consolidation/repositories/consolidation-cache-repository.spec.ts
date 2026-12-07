import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyConsolidationTestSchema } from '../__tests__/consolidation-test-schema.js';
import { ClusterJudgeScoreRepository, LabelFreeVectorRepository } from './consolidation-cache-repository.js';

describe('#1972: consolidation cache repositories', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyConsolidationTestSchema(db);
  });

  afterEach(() => {
    db.close();
  });

  describe('ClusterJudgeScoreRepository', () => {
    it('load reads the scope oldest-used first within the limit and deletes nothing', () => {
      const repo = new ClusterJudgeScoreRepository(db);
      const insert = db.prepare('INSERT INTO cluster_judge_score VALUES (?, ?, ?, ?)');
      insert.run('a', 's1', 0.1, '2026-12-01T00:00:00.000Z');
      insert.run('b', 's1', 0.2, '2026-12-03T00:00:00.000Z');
      insert.run('c', 's1', 0.3, '2026-12-02T00:00:00.000Z');
      insert.run('d', 's2', 0.4, '2026-12-04T00:00:00.000Z');

      expect(repo.load('s1', 2)).toEqual([
        ['c', 0.3],
        ['b', 0.2]
      ]);
      expect(db.prepare('SELECT COUNT(*) AS n FROM cluster_judge_score').get()).toEqual({ n: 4 });
    });

    it('load works on a read-only connection', () => {
      const file = join(mkdtempSync(join(tmpdir(), 'cjs-')), 'cache.db');
      const writable = new Database(file);
      applyConsolidationTestSchema(writable);
      new ClusterJudgeScoreRepository(writable).save('s1', [['a', 0.1]]);
      writable.close();
      const readonly = new Database(file, { readonly: true });
      expect(new ClusterJudgeScoreRepository(readonly).load('s1', 10)).toEqual([['a', 0.1]]);
      readonly.close();
    });

    it('prune deletes other scopes and the oldest rows past the limit', () => {
      const repo = new ClusterJudgeScoreRepository(db);
      const insert = db.prepare('INSERT INTO cluster_judge_score VALUES (?, ?, ?, ?)');
      insert.run('a', 's1', 0.1, '2026-12-01T00:00:00.000Z');
      insert.run('b', 's1', 0.2, '2026-12-03T00:00:00.000Z');
      insert.run('c', 's1', 0.3, '2026-12-02T00:00:00.000Z');
      insert.run('d', 's2', 0.4, '2026-12-04T00:00:00.000Z');

      repo.prune('s1', 2);

      expect(db.prepare('SELECT cache_key FROM cluster_judge_score ORDER BY cache_key').all()).toEqual([
        { cache_key: 'b' },
        { cache_key: 'c' }
      ]);
    });

    it('save overwrites a score, touch skips rows used within a day, remove deletes', () => {
      const repo = new ClusterJudgeScoreRepository(db);
      repo.save('s1', [['a', 0.1]]);
      repo.save('s1', [['a', 0.5]]);
      db.prepare(`INSERT INTO cluster_judge_score VALUES ('old', 's1', 0.2, '2020-01-01T00:00:00.000Z')`).run();
      const fresh = (db.prepare(`SELECT last_used_at FROM cluster_judge_score WHERE cache_key = 'a'`).get() as { last_used_at: string }).last_used_at;

      repo.touch(['a', 'old']);

      const rows = db.prepare('SELECT cache_key, score, last_used_at FROM cluster_judge_score ORDER BY cache_key').all() as Array<{ cache_key: string; score: number; last_used_at: string }>;
      expect(rows[0]).toEqual({ cache_key: 'a', score: 0.5, last_used_at: fresh });
      expect(rows[1]!.last_used_at).not.toBe('2020-01-01T00:00:00.000Z');
      repo.remove(['a']);
      expect(db.prepare('SELECT cache_key FROM cluster_judge_score').all()).toEqual([{ cache_key: 'old' }]);
    });

    it('removes more keys than one statement takes', () => {
      const repo = new ClusterJudgeScoreRepository(db);
      const keys = Array.from({ length: 1200 }, (_, i) => `k${i}`);
      repo.save('s1', keys.map(k => [k, 0.5]));
      repo.remove(keys);
      expect(db.prepare('SELECT COUNT(*) AS n FROM cluster_judge_score').get()).toEqual({ n: 0 });
    });
  });

  describe('LabelFreeVectorRepository', () => {
    it('round-trips a vector as float32, replaces it on save and drops it with its memory', () => {
      db.prepare(`INSERT INTO memory_item (id, type, content) VALUES ('m1', 'episodic', 'x')`).run();
      const repo = new LabelFreeVectorRepository(db);
      repo.save([{ id: 'm1', key: 'p:m:h1', vector: [0.25, -0.5, 1] }]);
      repo.save([{ id: 'm1', key: 'p:m:h2', vector: [1, 2, 3] }]);

      expect(repo.loadAll()).toEqual([{ id: 'm1', key: 'p:m:h2', vector: [1, 2, 3] }]);
      db.prepare(`DELETE FROM memory_item WHERE id = 'm1'`).run();
      expect(repo.loadAll()).toEqual([]);
    });

    it('a memory deleted meanwhile loses only its own row, not the whole save', () => {
      db.prepare(`INSERT INTO memory_item (id, type, content) VALUES ('m1', 'episodic', 'x'), ('m3', 'episodic', 'z')`).run();
      const repo = new LabelFreeVectorRepository(db);
      repo.save([
        { id: 'm1', key: 'k', vector: [1] },
        { id: 'm2', key: 'k', vector: [2] },
        { id: 'm3', key: 'k', vector: [3] }
      ]);
      expect(repo.loadAll().map(r => r.id).sort()).toEqual(['m1', 'm3']);
    });

    it('remove deletes the given ids only', () => {
      db.prepare(`INSERT INTO memory_item (id, type, content) VALUES ('m1', 'episodic', 'x'), ('m2', 'episodic', 'y')`).run();
      const repo = new LabelFreeVectorRepository(db);
      repo.save([
        { id: 'm1', key: 'k', vector: [1] },
        { id: 'm2', key: 'k', vector: [2] }
      ]);
      repo.remove(['m1']);
      expect(repo.loadAll().map(r => r.id)).toEqual(['m2']);
    });
  });
});
