import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { MemoryInjectionPrompt } from '../memory-injection-prompt.js';
import { RecallTool } from '../../recall/recall-tool.js';
import { setupTestDatabase, cleanupTestDatabase } from '../../../../test/helpers/test-database.js';
import { createHybridSearchEngine } from '../../../search/algorithms/hybrid-search-engine.js';
import { MemoryEmbeddingService } from '../../../embedding/services/memory-embedding-service.js';
import { sqliteRepositoryProvider } from '../../../../infrastructure/database/factories/sqlite-repository-provider.js';
import { mementoConfig } from '../../../../shared/config/index.js';
import type { ToolContext } from '../../../tools/types.js';

const SUMMARY_ORIGIN = JSON.stringify({ tool: 'sleep-consolidation' });

describe('memory_injection 은 수면 정리 요약을 싣지 않는다', () => {
  let db: Database.Database;
  let context: ToolContext;
  let savedMax: number;

  const insert = (id: string, type: string, origin: string | null, importance = 0.5) => {
    db.prepare(
      'INSERT INTO memory_item (id, type, content, importance, origin_source, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(id, type, `penguin deploy note ${id}`, importance, origin, '2026-11-01T00:00:00.000Z');
  };

  beforeEach(async () => {
    savedMax = mementoConfig.relatedMemoriesMax;
    mementoConfig.relatedMemoriesMax = 0;
    db = await setupTestDatabase();
    const embeddingService = new MemoryEmbeddingService();
    const hybridSearchEngine = createHybridSearchEngine(sqliteRepositoryProvider, undefined, embeddingService);
    context = { db, services: { repositories: sqliteRepositoryProvider, hybridSearchEngine, embeddingService } };
  });

  afterEach(async () => {
    mementoConfig.relatedMemoriesMax = savedMax;
    await cleanupTestDatabase(db);
  });

  async function inject(args: Record<string, unknown> = {}) {
    const result = await new MemoryInjectionPrompt().handle({ query: 'penguin deploy', ...args }, context);
    return JSON.parse(result.content?.[0]?.text ?? '{}');
  }

  it('요약이 차지하던 칸을 다음 기억이 채우고 recall 에는 그대로 나온다', async () => {
    insert('sum-a', 'semantic', SUMMARY_ORIGIN, 1);
    insert('sum-b', 'semantic', SUMMARY_ORIGIN, 1);
    insert('note-a', 'episodic', null);
    insert('note-b', 'episodic', null);

    const data = await inject({ max_memories: 2 });

    expect(data.memories_used).toBe(2);
    expect(data.message).toContain('penguin deploy note note-a');
    expect(data.message).toContain('penguin deploy note note-b');
    expect(data.message).not.toContain('note sum-');

    const recall = await new RecallTool().handle({ query: 'penguin deploy', memory_types: ['semantic'] }, context);
    const ids = JSON.parse(recall.content?.[0]?.text ?? '{}').items.map((item: { id: string }) => item.id);
    expect(ids.sort()).toEqual(['sum-a', 'sum-b']);
  });

  it('사람이 저장한 semantic 과 origin_source 가 비었거나 깨진 기억은 나온다', async () => {
    const kept: Array<[string, string | null]> = [
      ['human', JSON.stringify({ tool: 'remember' })],
      ['null', null],
      ['empty', ''],
      ['broken', '{not json'],
      ['object', '{}'],
    ];
    for (const [id, origin] of kept) insert(id, 'semantic', origin);
    insert('summary', 'semantic', SUMMARY_ORIGIN, 1);

    const data = await inject({ max_memories: 10, token_budget: 4000 });

    for (const [id] of kept) expect(data.message).toContain(`penguin deploy note ${id}`);
    expect(data.message).not.toContain('penguin deploy note summary');
    expect(data.memories_used).toBe(kept.length);
  });

  it('연관 기억 절에도 요약을 붙이지 않는다', async () => {
    insert('seed', 'episodic', null);
    db.prepare("INSERT INTO memory_item (id, type, content, origin_source) VALUES ('sum-linked', 'semantic', 'walrus summary', ?)").run(SUMMARY_ORIGIN);
    db.prepare("INSERT INTO memory_item (id, type, content) VALUES ('linked', 'episodic', 'walrus detail')").run();
    const relate = db.prepare("INSERT INTO memory_relation (source_id, target_id, relation_type, confidence) VALUES ('seed', ?, 'FOLLOWS', 0.8)");
    relate.run('sum-linked');
    relate.run('linked');
    mementoConfig.relatedMemoriesMax = 3;

    const data = await inject({ max_memories: 1 });

    expect(data.message).toContain('walrus detail');
    expect(data.message).not.toContain('walrus summary');
    expect(data.related_count).toBe(1);
  });
});
