import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { MemoryInjectionPrompt } from '../memory-injection-prompt.js';
import { setupTestDatabase, cleanupTestDatabase } from '../../../../test/helpers/test-database.js';
import { createHybridSearchEngine } from '../../../search/algorithms/hybrid-search-engine.js';
import { MemoryEmbeddingService } from '../../../embedding/services/memory-embedding-service.js';
import { sqliteRepositoryProvider } from '../../../../infrastructure/database/factories/sqlite-repository-provider.js';
import { mementoConfig } from '../../../../shared/config/index.js';
import type { ToolContext } from '../../../tools/types.js';

describe('memory_injection 연관 기억 (#1932)', () => {
  let db: Database.Database;
  let context: ToolContext;
  const tool = new MemoryInjectionPrompt();
  let savedMax: number;

  beforeEach(async () => {
    savedMax = mementoConfig.relatedMemoriesMax;
    db = await setupTestDatabase();
    const embeddingService = new MemoryEmbeddingService();
    const hybridSearchEngine = createHybridSearchEngine(sqliteRepositoryProvider, undefined, embeddingService);
    context = { db, services: { repositories: sqliteRepositoryProvider, hybridSearchEngine, embeddingService } };

    const insert = db.prepare("INSERT INTO memory_item (id, type, content, importance, created_at) VALUES (?, 'episodic', ?, 0.5, ?)");
    insert.run('seed', '이슈 #1932 연관 기억 설계', '2026-11-01T00:00:00.000Z');
    insert.run('same-issue', '#1932 구현 메모', '2026-11-02T00:00:00.000Z');
    insert.run('linked', '이어진 기억', '2026-11-03T00:00:00.000Z');
    db.prepare("INSERT INTO memory_relation (source_id, target_id, relation_type, confidence) VALUES ('seed', 'linked', 'FOLLOWS', 0.8)").run();
    vi.spyOn(hybridSearchEngine, 'search').mockResolvedValue({
      items: [{
        id: 'seed',
        content: '이슈 #1932 연관 기억 설계',
        type: 'episodic',
        importance: 0.5,
        created_at: '2026-11-01T00:00:00.000Z',
        finalScore: 0.9,
      }],
      total_count: 1,
      query_time: 1,
    } as never);
  });

  afterEach(async () => {
    mementoConfig.relatedMemoriesMax = savedMax;
    vi.restoreAllMocks();
    await cleanupTestDatabase(db);
  });

  async function inject(ctx: ToolContext = context) {
    const result = await tool.handle({ query: '#1932' }, ctx);
    return JSON.parse(result.content?.[0]?.text ?? '{}');
  }

  it('설정 3 이면 펜스 안 자료 끝에 연관 기억 절이 붙고 JSON 에는 related_count 만 는다', async () => {
    mementoConfig.relatedMemoriesMax = 3;

    const data = await inject();

    const body: string = data.message;
    const close = body.search(/<\/memento-material-/);
    const section = body.indexOf('## 연관 기억');
    expect(section).toBeGreaterThan(0);
    expect(section).toBeLessThan(close);
    expect(body).toContain('- same-issue (episodic, same issue #1932, 저장 2026-11-02 00:00Z): #1932 구현 메모');
    expect(body).toContain('- linked (episodic, FOLLOWS, 저장 2026-11-03 00:00Z): 이어진 기억');
    expect(data.related_count).toBe(2);
    expect(data).not.toHaveProperty('related_memories');

    mementoConfig.relatedMemoriesMax = 0;
    const off = await inject();
    expect(data.token_estimate).toBeGreaterThan(off.token_estimate);
  });

  it('설정 0 이면 절과 related_count 가 없고 관계와 이슈 조회도 하지 않는다', async () => {
    mementoConfig.relatedMemoriesMax = 0;
    const prepare = vi.spyOn(db, 'prepare');

    const data = await inject();

    expect(data.message).not.toContain('## 연관 기억');
    expect(data).not.toHaveProperty('related_count');
    const sqls = prepare.mock.calls.map(([sql]) => String(sql));
    expect(sqls.some((sql) => sql.includes('FROM memory_relation'))).toBe(false);
    expect(sqls.some((sql) => sql.includes('memory_item_fts MATCH'))).toBe(false);
  });

  it('읽기 권한이 없는 호출자에게는 붙이지 않는다', async () => {
    mementoConfig.relatedMemoriesMax = 3;

    const data = await inject({ ...context, canReadMemories: false });

    expect(data.message).not.toContain('## 연관 기억');
    expect(data).not.toHaveProperty('related_count');
  });
});
