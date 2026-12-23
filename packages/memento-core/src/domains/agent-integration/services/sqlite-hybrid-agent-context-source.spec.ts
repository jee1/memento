import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HybridSearchEngine } from '../../search/algorithms/hybrid-search-engine.js';
import type { MemorySearchFilters } from '../../../shared/types/search.types.js';
import type { CallerMemoryScope } from '../../../shared/utils/owned-ids.js';
import { AgentContextRecallService, type AgentContextScope } from './agent-context-recall-service.js';
import { SqliteHybridAgentContextSource } from './sqlite-hybrid-agent-context-source.js';

describe('SqliteHybridAgentContextSource', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    db.exec(`
      CREATE TABLE memory_item (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        content TEXT NOT NULL,
        importance REAL NOT NULL,
        privacy_scope TEXT NOT NULL,
        owner_id TEXT,
        project_id TEXT,
        process_id TEXT,
        session_id TEXT,
        confidence REAL,
        created_at TEXT NOT NULL,
        tags TEXT,
        is_deleted INTEGER DEFAULT 0,
        superseded_by TEXT,
        origin_source TEXT
      );
      INSERT INTO memory_item (id, type, content, importance, privacy_scope, owner_id,
        project_id, process_id, session_id, confidence, created_at, tags) VALUES
        (
          'memory-a', 'semantic', 'stored content', 0.8, 'private',
          'owner-a', 'project-a', 'process-a', 'session-a', 0.75,
          '2026-06-06T00:00:00.000Z', '["auth"]'
        );
    `);
  });

  afterEach(() => {
    db.close();
  });

  it('rechecks current state after search and revives the predecessor when its target is deleted (#1552)', async () => {
    db.exec(`INSERT INTO memory_item (id, type, content, importance, privacy_scope, owner_id, project_id, created_at)
      VALUES ('target', 'semantic', 'replacement', 0.8, 'private', 'owner-a', 'project-a', '2026-06-06T00:00:00.000Z')`);
    const search = vi.fn().mockImplementation(async () => {
      db.prepare("UPDATE memory_item SET superseded_by = 'target' WHERE id = 'memory-a'").run();
      return { items: [{ id: 'memory-a', finalScore: 0.85 }], total_count: 1, query_time: 1 };
    });
    const source = new SqliteHybridAgentContextSource({
      db, hybridSearchEngine: { search } as unknown as HybridSearchEngine,
    });
    const request = { query: 'authentication', scope: { ownerId: 'owner-a', projectId: 'project-a' }, limit: 10 };

    expect((await source.recall(request)).items).toEqual([]);
    db.prepare("UPDATE memory_item SET is_deleted = 1 WHERE id = 'target'").run();
    expect((await source.recall(request)).items.map(item => item.id)).toEqual(['memory-a']);
    db.prepare("DELETE FROM memory_item WHERE id = 'target'").run();
    expect((await source.recall(request)).items.map(item => item.id)).toEqual(['memory-a']);
    db.prepare("UPDATE memory_item SET is_deleted = 1 WHERE id = 'memory-a'").run();
    expect((await source.recall(request)).items).toEqual([]);
  });

  it('maps hybrid hits to scope-aware candidates using authoritative database metadata', async () => {
    const search = vi.fn().mockResolvedValue({
      items: [{
        id: 'memory-a',
        content: 'search content',
        type: 'semantic',
        importance: 0.8,
        created_at: '2026-06-06T00:00:00.000Z',
        pinned: false,
        textScore: 0.7,
        vectorScore: 0.9,
        finalScore: 0.85,
        recall_reason: 'hybrid',
      }],
      total_count: 1,
      query_time: 4,
      fallback_used: false,
    });
    const source = new SqliteHybridAgentContextSource({
      db,
      hybridSearchEngine: { search } as unknown as HybridSearchEngine,
    });

    const result = await source.recall({
      query: 'authentication',
      scope: {
        ownerId: 'owner-a',
        projectId: 'project-a',
        processId: 'process-a',
        sessionId: 'session-a',
      },
      limit: 10,
    });

    expect(search).toHaveBeenCalledWith(db, expect.objectContaining({
      query: 'authentication',
      limit: 10,
    }));
    expect(result.items).toEqual([{
      id: 'memory-a',
      content: 'stored content',
      type: 'semantic',
      relevance: 0.85,
      importance: 0.8,
      createdAt: '2026-06-06T00:00:00.000Z',
      provenanceConfidence: 0.75,
      privacyScope: 'private',
      ownerId: 'owner-a',
      projectId: 'project-a',
      processId: 'process-a',
      sessionId: 'session-a',
      topics: ['auth'],
    }]);
  });

  it('marks hybrid fallback as degraded without discarding available items', async () => {
    const search = vi.fn().mockResolvedValue({
      items: [{
        id: 'memory-a',
        content: 'search content',
        type: 'semantic',
        importance: 0.8,
        created_at: '2026-06-06T00:00:00.000Z',
        pinned: false,
        textScore: 0.7,
        vectorScore: 0,
        finalScore: 0.7,
        recall_reason: 'text fallback',
      }],
      total_count: 1,
      query_time: 4,
      fallback_used: true,
    });
    const source = new SqliteHybridAgentContextSource({
      db,
      hybridSearchEngine: { search } as unknown as HybridSearchEngine,
    });

    const result = await source.recall({
      query: 'authentication',
      scope: { ownerId: 'owner-a', projectId: 'project-a' },
      limit: 10,
    });

    expect(result.items).toHaveLength(1);
    expect(result.degradedReason).toEqual({
      code: 'search_fallback',
      message: 'hybrid search used a fallback path',
    });
  });
  it('finds the caller\'s own shared memory when other owners\' shares outrank it in the same project', async () => {
    const insert = db.prepare(`INSERT INTO memory_item (id, type, content, importance, privacy_scope, owner_id, project_id, created_at)
      VALUES (?, 'semantic', ?, 0.8, 'team', ?, 'project-a', '2026-06-06T00:00:00.000Z')`);
    for (let i = 0; i < 40; i += 1) insert.run(`other-${i}`, `release checklist ${i}`, 'owner-b');
    insert.run('own-team', 'own release checklist', 'owner-a');
    const rows = db.prepare(`SELECT id, privacy_scope, owner_id, project_id FROM memory_item`).all() as Array<Record<string, string | null>>;
    // 필터와 상한을 지키는 검색: 남의 행이 점수가 높아 상한을 먼저 채운다
    const search = async (_db: unknown, request: { filters: MemorySearchFilters; limit: number }) => {
      const { privacy_scope: privacy, owner_id: owner, project_id: project } = request.filters;
      const items = rows
        .filter((row) => (!privacy || privacy.includes(row.privacy_scope as 'team'))
          && (owner === undefined || owner === '' || [owner].flat().includes(row.owner_id as string))
          && (!project || row.project_id === project))
        .map((row) => ({ id: row.id, finalScore: row.owner_id === 'owner-b' ? 0.9 : 0.5 }))
        .sort((a, b) => b.finalScore - a.finalScore)
        .slice(0, request.limit);
      return { items, total_count: items.length, query_time: 1 };
    };
    const service = new AgentContextRecallService({
      sources: [new SqliteHybridAgentContextSource({ db, hybridSearchEngine: { search } as unknown as HybridSearchEngine })],
    });

    for (const callerScope of [{ owner_id: 'owner-a' }, { owner_id: 'owner-a', project_id: 'project-a' }]) {
      const result = await service.buildContext({
        query: 'release checklist',
        scope: { ownerId: 'owner-a', projectId: 'project-a' },
        tokenBudget: 1000,
        callerScope,
      });

      expect({ callerScope, picked: result.selected.map((item) => item.id).includes('own-team') }).toEqual({ callerScope, picked: true });
    }
  });

  it('injects a private memory with an empty owner to a session of no owner in its project', async () => {
    db.prepare(`INSERT INTO memory_item (id, type, content, importance, privacy_scope, owner_id, project_id, created_at)
      VALUES ('own-empty', 'semantic', 'release checklist', 0.8, 'private', '', 'project-a', '2026-06-06T00:00:00.000Z')`).run();
    const rows = db.prepare(`SELECT id, privacy_scope, owner_id, project_id FROM memory_item`).all() as Array<Record<string, string | null>>;
    const search = async (_db: unknown, request: { filters: MemorySearchFilters; limit: number }) => {
      const { privacy_scope: privacy, owner_id: owner, owner_absent: absent, project_id: project } = request.filters;
      const items = rows
        .filter((row) => (!privacy || privacy.includes(row.privacy_scope as 'private'))
          && (owner === undefined || [owner].flat().includes(row.owner_id as string))
          && (!absent || !row.owner_id)
          && (!project || row.project_id === project))
        .map((row) => ({ id: row.id, finalScore: 0.5 }));
      return { items, total_count: items.length, query_time: 1 };
    };
    const service = new AgentContextRecallService({
      sources: [new SqliteHybridAgentContextSource({ db, hybridSearchEngine: { search } as unknown as HybridSearchEngine })],
    });

    for (const ownerId of [null, '']) {
      const result = await service.buildContext({
        query: 'release checklist',
        scope: { ownerId, projectId: 'project-a' },
        tokenBudget: 1000,
        callerScope: { project_id: 'project-a' },
      });

      expect({ ownerId, picked: result.selected.map((item) => item.id) }).toEqual({ ownerId, picked: ['own-empty'] });
    }
  });

  it('finds the caller\'s own memories of no project when its own memories of another project outrank them', async () => {
    const insert = db.prepare(`INSERT INTO memory_item (id, type, content, importance, privacy_scope, owner_id, project_id, created_at)
      VALUES (?, 'semantic', ?, 0.8, ?, 'owner-a', ?, '2026-06-06T00:00:00.000Z')`);
    for (const privacy of ['private', 'public']) {
      for (let i = 0; i < 40; i += 1) insert.run(`elsewhere-${privacy}-${i}`, `release checklist ${i}`, privacy, 'project-b');
      insert.run(`own-none-${privacy}`, `own ${privacy} release checklist with no project`, privacy, null);
    }
    insert.run('own-empty-private', 'own release checklist under an empty project', 'private', '');
    const rows = db.prepare(`SELECT id, privacy_scope, owner_id, project_id FROM memory_item`).all() as Array<Record<string, string | null>>;
    // 필터와 상한을 지키는 검색: 다른 project 의 행이 점수가 높아 상한을 먼저 채운다
    const search = async (_db: unknown, request: { filters: MemorySearchFilters; limit: number }) => {
      const filters = request.filters as MemorySearchFilters & { project_absent?: true };
      const items = rows
        .filter((row) => (!filters.privacy_scope || filters.privacy_scope.includes(row.privacy_scope as 'private'))
          && (filters.owner_id === undefined || [filters.owner_id].flat().includes(row.owner_id as string))
          && (!filters.owner_absent || !row.owner_id)
          && (!filters.project_id || row.project_id === filters.project_id)
          && (!filters.project_absent || !row.project_id))
        .map((row) => ({ id: row.id, finalScore: row.project_id === 'project-b' ? 0.9 : 0.5 }))
        .sort((a, b) => b.finalScore - a.finalScore)
        .slice(0, request.limit);
      return { items, total_count: items.length, query_time: 1 };
    };
    const service = new AgentContextRecallService({
      sources: [new SqliteHybridAgentContextSource({ db, hybridSearchEngine: { search } as unknown as HybridSearchEngine })],
    });

    const cases: Array<[AgentContextScope, CallerMemoryScope]> = [
      [{ ownerId: 'owner-a', projectId: 'project-a' }, { owner_id: 'owner-a', project_id: 'project-a' }],
      [{ ownerId: 'owner-a', projectId: 'project-a' }, { owner_id: 'owner-a' }],
      [{ ownerId: 'owner-a', projectId: 'project-a' }, {}],
      [{ ownerId: 'owner-a' }, { owner_id: 'owner-a' }],
      [{ ownerId: 'owner-a', projectId: '' }, {}],
    ];
    for (const [scope, callerScope] of cases) {
      const result = await service.buildContext({ query: 'release checklist', scope, tokenBudget: 1000, callerScope });

      const picked = result.selected.map((item) => item.id);
      expect({ scope, callerScope, own: ['own-none-private', 'own-none-public', 'own-empty-private'].filter((id) => picked.includes(id)) })
        .toEqual({ scope, callerScope, own: ['own-none-private', 'own-none-public', 'own-empty-private'] });
    }
  });

  it('finds the own memory of no project of a session of no owner when memories of no owner in another project outrank it', async () => {
    const insert = db.prepare(`INSERT INTO memory_item (id, type, content, importance, privacy_scope, owner_id, project_id, session_id, created_at)
      VALUES (?, 'semantic', ?, 0.8, 'private', NULL, ?, 'session-z', '2026-06-06T00:00:00.000Z')`);
    for (let i = 0; i < 40; i += 1) insert.run(`elsewhere-${i}`, `release checklist ${i}`, 'project-b');
    insert.run('own-none', 'own release checklist of no project', null);
    const rows = db.prepare(`SELECT id, owner_id, project_id FROM memory_item WHERE session_id = 'session-z'`).all() as Array<Record<string, string | null>>;
    const search = async (_db: unknown, request: { filters: MemorySearchFilters; limit: number }) => {
      const filters = request.filters as MemorySearchFilters & { project_absent?: true };
      const items = rows
        .filter((row) => (!filters.privacy_scope || filters.privacy_scope.includes('private'))
          && (!filters.owner_absent || !row.owner_id)
          && (!filters.project_id || row.project_id === filters.project_id)
          && (!filters.project_absent || !row.project_id))
        .map((row) => ({ id: row.id, finalScore: row.project_id === 'project-b' ? 0.9 : 0.5 }))
        .sort((a, b) => b.finalScore - a.finalScore)
        .slice(0, request.limit);
      return { items, total_count: items.length, query_time: 1 };
    };
    const service = new AgentContextRecallService({
      sources: [new SqliteHybridAgentContextSource({ db, hybridSearchEngine: { search } as unknown as HybridSearchEngine })],
    });

    const result = await service.buildContext({ query: 'release checklist', scope: { ownerId: null, sessionId: 'session-z' }, tokenBudget: 1000, callerScope: {} });

    expect(result.selected.map((item) => item.id)).toEqual(['own-none']);
  });
});
