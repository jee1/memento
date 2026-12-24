/**
 * #998: filters_applied 키 ↔ buildMemoryFilterSql 절 드리프트 가드
 */

import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { getAppliedRecallFilters } from '../../domains/memory/recall/recall-tool-filters.js';
import type { MemorySearchFilters } from '../types/search.types.js';
import { setupTestDatabase } from '../../test/helpers/test-database.js';
import { buildMemoryFilterSql, planKnnCandidates } from './memory-filter-sql.js';

const SAMPLE_VALUES: Record<string, unknown> = {
  type: ['semantic'],
  tags: ['alpha'],
  privacy_scope: ['private'],
  time_from: '2026-01-01T00:00:00Z',
  time_to: '2026-12-31T23:59:59Z',
  pinned: true,
  importance_min: 0.5,
  importance_max: 0.9,
  has_reflection_notes: true,
  owner_id: 'owner-1',
  process_id: 'process-1',
  session_id: 'session-1',
  project_id: 'project-1',
};

describe('memory-filter-sql contract (#998)', () => {
  it('getAppliedRecallFilters 가 에코하는 컬럼 필터 키마다 buildMemoryFilterSql 절을 만든다', () => {
    for (const [key, value] of Object.entries(SAMPLE_VALUES)) {
      const filters = { [key]: value } as MemorySearchFilters;
      const applied = getAppliedRecallFilters(filters);
      expect(applied).toHaveProperty(key);

      const { clauses } = buildMemoryFilterSql(filters, { itemAlias: 'm' });
      const baseline = buildMemoryFilterSql(undefined, { itemAlias: 'm' });
      expect(clauses.length).toBeGreaterThan(baseline.clauses.length);
    }
  });

  it('owner_absent keeps only rows with no owner (null or empty), and is not a recall filter key', async () => {
    const db = await setupTestDatabase();
    try {
      const insert = db.prepare(`INSERT INTO memory_item (id, type, content, owner_id) VALUES (?, 'semantic', ?, ?)`);
      insert.run('m-none', 'no owner', null);
      insert.run('m-empty', 'empty owner', '');
      insert.run('m-owned', 'owned', 'agent-b');
      const ids = (filters: MemorySearchFilters) => {
        const { clauses, params } = buildMemoryFilterSql(filters, { itemAlias: 'm' });
        const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
        return (db.prepare(`SELECT id FROM memory_item m ${where} ORDER BY id`).all(...params) as Array<{ id: string }>).map((row) => row.id);
      };
      expect(ids({ owner_absent: true })).toEqual(['m-empty', 'm-none']);
      expect(ids({})).toEqual(['m-empty', 'm-none', 'm-owned']);
      expect(getAppliedRecallFilters({ owner_absent: true })).not.toHaveProperty('owner_absent');
    } finally {
      db.close();
    }
  });

  it('project_absent keeps only rows with no project (null or empty), and is not a recall filter key', async () => {
    const db = await setupTestDatabase();
    try {
      const insert = db.prepare(`INSERT INTO memory_item (id, type, content, project_id) VALUES (?, 'semantic', ?, ?)`);
      insert.run('m-none', 'no project', null);
      insert.run('m-empty', 'empty project', '');
      insert.run('m-project', 'in a project', 'project-b');
      const ids = (filters: MemorySearchFilters) => {
        const { clauses, params } = buildMemoryFilterSql(filters, { itemAlias: 'm' });
        const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
        return (db.prepare(`SELECT id FROM memory_item m ${where} ORDER BY id`).all(...params) as Array<{ id: string }>).map((row) => row.id);
      };
      expect(ids({ project_absent: true })).toEqual(['m-empty', 'm-none']);
      expect(ids({})).toEqual(['m-empty', 'm-none', 'm-project']);
      expect(getAppliedRecallFilters({ project_absent: true })).not.toHaveProperty('project_absent');
    } finally {
      db.close();
    }
  });

  it('exclude_consolidation_summaries drops only sleep summaries (NULL-safe), and is not a recall filter key', async () => {
    const db = await setupTestDatabase();
    try {
      const insert = db.prepare('INSERT INTO memory_item (id, type, content, origin_source) VALUES (?, ?, ?, ?)');
      const summary = JSON.stringify({ tool: 'sleep-consolidation' });
      insert.run('summary', 'semantic', 'a', summary);
      insert.run('episodic-same-tool', 'episodic', 'b', summary);
      insert.run('human', 'semantic', 'c', JSON.stringify({ tool: 'remember' }));
      insert.run('null', 'semantic', 'd', null);
      insert.run('empty', 'semantic', 'e', '');
      insert.run('broken', 'semantic', 'f', '{not json');
      insert.run('no-tool', 'semantic', 'g', '{}');
      const { clauses, params } = buildMemoryFilterSql({ exclude_consolidation_summaries: true }, { itemAlias: 'm' });
      const ids = (db.prepare(`SELECT id FROM memory_item m WHERE ${clauses.join(' AND ')} ORDER BY id`).all(...params) as Array<{ id: string }>).map((row) => row.id);
      expect(ids).toEqual(['broken', 'empty', 'episodic-same-tool', 'human', 'no-tool', 'null']);
      expect(getAppliedRecallFilters({ exclude_consolidation_summaries: true })).not.toHaveProperty('exclude_consolidation_summaries');
    } finally {
      db.close();
    }
  });

  it('one malformed tags value does not abort a tag filter (#1390)', () => {
    const db = new Database(':memory:');
    try {
      db.exec('CREATE TABLE memory_item (id TEXT PRIMARY KEY, tags TEXT, superseded_by TEXT, is_deleted INTEGER DEFAULT 0)');
      const insert = db.prepare('INSERT INTO memory_item (id, tags) VALUES (?, ?)');
      insert.run('good', '["alpha"]');
      insert.run('other', '["beta"]');
      insert.run('broken', '{not-json');

      const { clauses, params } = buildMemoryFilterSql({ tags: ['alpha'] }, { itemAlias: 'm' });
      const rows = db.prepare(`SELECT id FROM memory_item m WHERE ${clauses.join(' AND ')}`).all(...params) as { id: string }[];

      expect(rows.map((row) => row.id)).toEqual(['good']);
    } finally {
      db.close();
    }
  });

  it('버전 체인·diff 와 all_versions 는 buildMemoryFilterSql 에 없다', () => {
    for (const key of ['include_version_chain', 'include_diff_with', 'version_series_id', 'version_number'] as const) {
      const filters = { [key]: key === 'version_number' ? 2 : 'latest' } as MemorySearchFilters;
      const { clauses } = buildMemoryFilterSql(filters, { itemAlias: 'm' });
      expect(clauses).toEqual(buildMemoryFilterSql(undefined, { itemAlias: 'm' }).clauses);
    }
    const allVersions = buildMemoryFilterSql({ version_filter: 'all_versions' }, { itemAlias: 'm' });
    expect(allVersions.clauses).toEqual(buildMemoryFilterSql(undefined, { itemAlias: 'm' }).clauses);
    const bareSpecific = buildMemoryFilterSql({ version_filter: 'specific_version' }, { itemAlias: 'm' });
    expect(bareSpecific.clauses).toEqual(buildMemoryFilterSql(undefined, { itemAlias: 'm' }).clauses);
  });

  it('latest_only 와 specific_version 은 LIMIT 전에 거는 절을 만든다', () => {
    const latest = buildMemoryFilterSql({ version_filter: 'latest_only' }, { itemAlias: 'm' });
    expect(latest.clauses.join('\n')).toContain('NOT EXISTS');
    expect(latest.params).toEqual([]);

    const specific = buildMemoryFilterSql(
      { version_filter: 'specific_version', version_series_id: 'series-a', version_number: 2 },
      { itemAlias: 'm' }
    );
    expect(specific.clauses.join('\n')).toContain('m.version_series_id = ?');
    expect(specific.clauses.join('\n')).toContain('COALESCE(m.version, 0) = ?');
    expect(specific.params).toEqual(['series-a', 2]);
  });
});

describe('current state SQL (#1552)', () => {
  function fixture() {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE memory_item (
      id TEXT PRIMARY KEY, superseded_by TEXT, is_deleted INTEGER DEFAULT 0,
      owner_id TEXT, project_id TEXT, privacy_scope TEXT DEFAULT 'private'
    );
    INSERT INTO memory_item (id, superseded_by, owner_id, project_id) VALUES
      ('a', 'b', 'owner-a', 'project-a'), ('b', 'c', 'owner-a', 'project-a'),
      ('c', NULL, 'owner-a', 'project-a'), ('foreign', NULL, 'owner-b', 'project-b'),
      ('dangling', 'missing', 'owner-a', 'project-a');`);
    return db;
  }

  function ids(db: Database.Database, filters?: MemorySearchFilters) {
    const { clauses, params } = buildMemoryFilterSql(filters, { itemAlias: 'm' });
    return (db.prepare(`SELECT m.id FROM memory_item m
      WHERE m.is_deleted = 0 ${clauses.map(c => `AND ${c}`).join(' ')} ORDER BY m.id`)
      .all(...params) as { id: string }[]).map(row => row.id);
  }

  it('undefined/empty filters still exclude superseded candidates', () => {
    const db = fixture();
    try {
      expect(ids(db)).toEqual(['c', 'dangling', 'foreign']);
      expect(ids(db, {})).toEqual(ids(db));
      expect(ids(db, { owner_id: 'owner-a', project_id: 'project-a' })).toEqual(['c', 'dangling']);
    } finally { db.close(); }
  });


  it('direct target soft/hard deletion revives only its predecessor', () => {
    const db = fixture();
    try {
      db.prepare("UPDATE memory_item SET is_deleted = 1 WHERE id = 'b'").run();
      expect(ids(db)).toEqual(['a', 'c', 'dangling', 'foreign']);
      db.prepare("DELETE FROM memory_item WHERE id = 'b'").run();
      expect(ids(db)).toEqual(['a', 'c', 'dangling', 'foreign']);
    } finally { db.close(); }
  });

  it('all NULL pointers are a result no-op and keep owner/project restrictions', () => {
    const db = fixture();
    try {
      db.exec('UPDATE memory_item SET superseded_by = NULL');
      expect(ids(db)).toEqual(['a', 'b', 'c', 'dangling', 'foreign']);
      expect(ids(db, { owner_id: 'owner-a', project_id: 'project-a' }))
        .toEqual(['a', 'b', 'c', 'dangling']);
    } finally { db.close(); }
  });
});

describe('KNN candidate plan (#1615)', () => {
  it('digs deeper by the embedding rows live pointers hide instead of scoping every candidate', async () => {
    const db = await setupTestDatabase();
    try {
      db.exec(`INSERT INTO memory_item (id, type, content, project_id) VALUES
          ('a', 'semantic', 'a', 'p'), ('b', 'semantic', 'b', 'p'), ('c', 'semantic', 'c', 'p'), ('dangling', 'semantic', 'd', 'p');
        UPDATE memory_item SET superseded_by = 'b' WHERE id = 'a';
        UPDATE memory_item SET superseded_by = 'c' WHERE id = 'b';
        UPDATE memory_item SET superseded_by = 'missing' WHERE id = 'dangling';`);
      const embedding = db.prepare(`INSERT INTO memory_embedding (memory_id, embedding_provider, projection_type, embedding, dim, dimensions)
        VALUES (?, ?, ?, ?, 2, 2)`);
      for (const [id, provider, projection] of [['a', 'minilm', 'native'], ['a', 'minilm', 'window:1'], ['a', 'tfidf', 'native'],
        ['b', 'minilm', 'native'], ['c', 'minilm', 'native'], ['dangling', 'minilm', 'native']]) {
        embedding.run(id, provider, projection, Buffer.from(new Float32Array([1, 0]).buffer));
      }
      expect(planKnnCandidates(db, {}, 'minilm', 100)).toEqual({ currentState: true, scoped: false, depth: 103 });
      expect(planKnnCandidates(db, undefined, 'tfidf', 100)).toEqual({ currentState: true, scoped: false, depth: 101 });
      expect(planKnnCandidates(db, { project_id: 'p' }, 'minilm', 100)).toEqual({ currentState: true, scoped: true, depth: 100 });
      expect(planKnnCandidates(db, {}, 'minilm', 4094)).toEqual({ currentState: true, scoped: true, depth: 4094 });
      expect(planKnnCandidates(db, { include_superseded: true }, 'minilm', 4094)).toEqual({ currentState: true, scoped: false, depth: 4094 });

      const statements: string[] = [];
      planKnnCandidates({ prepare: (sql: string) => { statements.push(sql); return db.prepare(sql); } } as never, {}, 'minilm', 100);
      const countPlan = db.prepare(`EXPLAIN QUERY PLAN ${statements.at(-1)!}`).all('minilm') as Array<{ detail: string }>;
      expect(countPlan[0]?.detail).toContain('idx_memory_item_superseded_by');

      db.exec('UPDATE memory_item SET superseded_by = NULL');
      expect(planKnnCandidates(db, {}, 'minilm', 100)).toEqual({ currentState: false, scoped: false, depth: 100 });
    } finally { db.close(); }
  });
});
