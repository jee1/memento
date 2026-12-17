import { describe, expect, it } from 'vitest';
import { buildSearchStatement } from './search-engine-sql-builder.js';
import { buildFTSQuery } from './search-engine-fts-query.js';

describe('buildSearchStatement', () => {
  it('project/process/session 범위를 후보 LIMIT 전에 적용한다', async () => {
    const result = await buildSearchStatement({
      db: {} as never,
      searchQuery: 'scoped recall',
      filters: {
        project_id: 'project-a',
        process_id: 'process-a',
        session_id: 'session-a',
      },
      limit: 1,
      hasIdFilter: false,
      preferFts: true,
      checkFTS5Availability: async () => true,
      buildFTSQuery: (query) => query,
    });

    const candidateLimitIndex = result.sql.lastIndexOf('LIMIT ?');
    expect(result.sql).toContain('m.project_id = ?');
    expect(result.sql).toContain('m.process_id = ?');
    expect(result.sql).toContain('m.session_id = ?');
    expect(result.sql.indexOf('m.process_id = ?')).toBeLessThan(candidateLimitIndex);
    expect(result.sql.indexOf('m.session_id = ?')).toBeLessThan(candidateLimitIndex);
    expect(result.params).toEqual([
      'scoped recall',
      'project-a',
      'process-a',
      'session-a',
      3,
    ]);
  });

  it('FTS 길은 reflection_notes LIKE 를 더하지 않아 정상 검색의 SQL 과 인자가 그대로다 (#2090)', async () => {
    const result = await buildSearchStatement({
      db: {} as never,
      searchQuery: 'timeout',
      filters: {},
      limit: 1,
      hasIdFilter: false,
      preferFts: true,
      checkFTS5Availability: async () => true,
      buildFTSQuery: (query) => query,
    });

    expect(result.sql).toContain('memory_item_fts MATCH ?');
    expect(result.sql).not.toContain('LIKE ?');
    expect(result.params).toEqual(['timeout', 3]);
  });

  it('LIKE fallback에서 검색 OR 그룹 뒤에 삭제 및 범위 조건을 적용한다', async () => {
    const result = await buildSearchStatement({
      db: {} as never,
      searchQuery: 'scoped recall',
      filters: {
        project_id: 'project-a',
        process_id: 'process-a',
        session_id: 'session-a',
      },
      limit: 1,
      hasIdFilter: false,
      preferFts: false,
      checkFTS5Availability: async () => false,
      buildFTSQuery: (query) => query,
    });

    const searchGroupEnd = result.sql.indexOf(')');
    expect(result.sql).toContain(
      'WHERE (m.content LIKE ? OR m.tags LIKE ? OR m.source LIKE ? OR m.reflection_notes LIKE ?)',
    );
    expect(result.sql.indexOf('(COALESCE(m.is_deleted, 0) = 0)')).toBeGreaterThan(searchGroupEnd);
    expect(result.sql.indexOf('m.project_id = ?')).toBeGreaterThan(searchGroupEnd);
    expect(result.sql.indexOf('m.process_id = ?')).toBeGreaterThan(searchGroupEnd);
    expect(result.sql.indexOf('m.session_id = ?')).toBeGreaterThan(searchGroupEnd);
  });

  it('LIKE fallback 은 조사 뗀 꼴이 아니라 원 질의를 그대로 LIKE 인자로 쓴다 (#1821)', async () => {
    const result = await buildSearchStatement({
      db: {} as never,
      searchQuery: '객체를 만들',
      filters: {},
      limit: 1,
      hasIdFilter: false,
      preferFts: false,
      checkFTS5Availability: async () => false,
      buildFTSQuery,
    });
    expect(result.params.slice(0, 4)).toEqual(['%객체를 만들%', '%객체를 만들%', '%객체를 만들%', '%객체를 만들%']);
  });

  it('tags 필터를 후보 LIMIT 전에 AND(⊇)로 적용한다 (#754)', async () => {
    const result = await buildSearchStatement({
      db: {} as never,
      searchQuery: 'channel isolation',
      filters: {
        tags: ['channel:discord', 'conv:c2'],
      },
      limit: 2,
      hasIdFilter: false,
      preferFts: true,
      checkFTS5Availability: async () => true,
      buildFTSQuery: (query) => query,
    });

    const candidateLimitIndex = result.sql.lastIndexOf('LIMIT ?');
    const tagExists =
      "EXISTS (SELECT 1 FROM json_each(CASE WHEN m.tags IS NOT NULL AND json_valid(m.tags) THEN m.tags ELSE '[]' END) WHERE value = ?)";
    expect(result.sql).toContain(tagExists);
    expect(result.sql.indexOf(tagExists)).toBeLessThan(candidateLimitIndex);
    expect(result.params).toEqual([
      'channel isolation',
      'channel:discord',
      'conv:c2',
      6,
    ]);
  });

  it('FTS5 rank는 낮은 값이 더 좋으므로 ASC로 정렬한다 (#787)', async () => {
    const result = await buildSearchStatement({
      db: {} as never,
      searchQuery: 'bm25 order',
      limit: 10,
      hasIdFilter: false,
      preferFts: true,
      checkFTS5Availability: async () => true,
      buildFTSQuery: (query) => query,
    });

    expect(result.sql).toMatch(/ORDER BY fts_rank ASC/);
    expect(result.sql).not.toMatch(/ORDER BY fts_rank DESC/);
    const limitIndex = result.sql.lastIndexOf('LIMIT ?');
    expect(result.sql.search(/ORDER BY fts_rank ASC/)).toBeLessThan(limitIndex);
  });

  it('latest_only 를 후보 LIMIT 전에 적용한다 (#1392)', async () => {
    const result = await buildSearchStatement({
      db: {} as never,
      searchQuery: 'deploy checklist',
      filters: { version_filter: 'latest_only' },
      limit: 2,
      hasIdFilter: false,
      preferFts: true,
      checkFTS5Availability: async () => true,
      buildFTSQuery: (query) => query,
    });

    const candidateLimitIndex = result.sql.lastIndexOf('LIMIT ?');
    expect(result.sql).toContain('NOT EXISTS');
    expect(result.sql.indexOf('NOT EXISTS')).toBeLessThan(candidateLimitIndex);
    expect(result.params.at(-1)).toBe(6);
  });
});
