import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanupTestDatabase, setupTestDatabase } from '../../../../../test/helpers/test-database.js';
import { buildFtsRankForIdsStatement, buildSearchStatement } from './search-engine-sql-builder.js';

/**
 * 운영 2026-12-04 의 낡은 통계(#1971): project_id 색인이 8행이던 때의 통계가 4개월 넘게 남아,
 * 계획기가 memory_item 을 먼저 훑고 행마다 FTS 를 다시 찾았다. 통계가 어떻든 FTS 를 먼저 읽어야 한다.
 */
function loadStaleStats(db: Database.Database): void {
  db.exec('ANALYZE');
  db.exec("DELETE FROM sqlite_stat1 WHERE tbl = 'memory_item'");
  const insert = db.prepare("INSERT INTO sqlite_stat1 (tbl, idx, stat) VALUES ('memory_item', ?, ?)");
  insert.run('idx_memory_item_project_id_type', '8 2 2');
  insert.run('idx_memory_item_type', '28185 7047');
  insert.run('sqlite_autoindex_memory_item_1', '28185 1');
  db.exec('ANALYZE sqlite_schema');
}

function firstPlanStep(db: Database.Database, sql: string, params: unknown[]): string {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>;
  return rows[0]?.detail ?? '';
}

async function projectScopedTextStatement(db: Database.Database) {
  return buildSearchStatement({
    db,
    searchQuery: 'recall',
    filters: { project_id: 'memento', type: ['episodic', 'semantic', 'procedural'] },
    limit: 10,
    hasIdFilter: false,
    preferFts: true,
    checkFTS5Availability: async () => true,
    buildFTSQuery: (query) => `"${query}"`,
    buildReflectionNotesSearchCondition: () => null,
  });
}

describe('FTS 조인 순서는 실행 계획 통계에 기대지 않는다 (#1971)', () => {
  let db: Database.Database;

  beforeEach(async () => {
    db = await setupTestDatabase();
    loadStaleStats(db);
  });

  afterEach(() => {
    cleanupTestDatabase(db);
  });

  it('낡은 통계에서 보통 JOIN 은 memory_item 을 먼저 읽는다 (재현)', async () => {
    const { sql, params } = await projectScopedTextStatement(db);
    const plainJoin = sql.replace('CROSS JOIN', 'JOIN');

    expect(firstPlanStep(db, plainJoin, params)).toMatch(/^SEARCH m USING INDEX idx_memory_item_project_id_type/);
  });

  it('텍스트 검색은 낡은 통계에서도 FTS 를 먼저 읽는다', async () => {
    const { sql, params, usedFtsQuery } = await projectScopedTextStatement(db);

    expect(usedFtsQuery).toBe(true);
    expect(firstPlanStep(db, sql, params)).toMatch(/^SCAN memory_item_fts VIRTUAL TABLE/);
  });

  it('후보 id 채점도 낡은 통계에서 FTS 를 먼저 읽는다', () => {
    const { sql, params } = buildFtsRankForIdsStatement('"recall"', ['a', 'b', 'c']);

    expect(firstPlanStep(db, sql, params)).toMatch(/^SCAN memory_item_fts VIRTUAL TABLE/);
  });
});
