import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { MemoryInjectionPrompt } from '../memory-injection-prompt.js';
import { setupTestDatabase, cleanupTestDatabase } from '../../../../test/helpers/test-database.js';
import { createHybridSearchEngine } from '../../../search/algorithms/hybrid-search-engine.js';
import { MemoryEmbeddingService } from '../../../embedding/services/memory-embedding-service.js';
import { sqliteRepositoryProvider } from '../../../../infrastructure/database/factories/sqlite-repository-provider.js';
import { mementoConfig } from '../../../../shared/config/index.js';

describe('memory_injection 의 MEMORY_INJECTION_QUERY_SENTENCES', () => {
  let db: Database.Database;
  const initial = mementoConfig.memoryInjectionQuerySentences;

  beforeEach(async () => {
    db = await setupTestDatabase();
  });

  afterEach(async () => {
    mementoConfig.memoryInjectionQuerySentences = initial;
    vi.restoreAllMocks();
    await cleanupTestDatabase(db);
  });

  it('기본은 꺼짐이고, 켜면 잘린 기억에 질문 낱말이 든 문장이 남는다', async () => {
    const filler = (name: string) => `${Array.from({ length: 300 }, (_, i) => `${name}${i}`).join(' ')}.`;
    const hit = '배포 태그는 커밋 뒤에 건다.';
    const content = ['첫 문장이다.', filler('앞'), hit, filler('뒤'), '끝 문장이다.'].join('\n');
    db.prepare("INSERT INTO memory_item (id, type, content, importance) VALUES ('m1', 'semantic', ?, 0.5)").run(content);
    const embeddingService = new MemoryEmbeddingService();
    const hybridSearchEngine = createHybridSearchEngine(sqliteRepositoryProvider, undefined, embeddingService);
    vi.spyOn(hybridSearchEngine, 'search').mockResolvedValue({
      items: [{ id: 'm1', content, type: 'semantic', importance: 0.5, finalScore: 0.9 }],
      total_count: 1,
      query_time: 1,
    } as never);
    const inject = async () => {
      const context = { db, services: { repositories: sqliteRepositoryProvider, hybridSearchEngine, embeddingService } };
      const result = await new MemoryInjectionPrompt().handle({ query: '배포 태그', token_budget: 300 }, context);
      return JSON.parse(result.content?.[0]?.text ?? '{}');
    };

    expect(initial).toBe(false);
    const off = await inject();
    mementoConfig.memoryInjectionQuerySentences = true;
    const on = await inject();

    expect(off.message).toContain('첫 문장이다');
    expect(off.message).not.toContain(hit);
    expect(on.message).toContain(hit);
    expect(on.token_estimate).toBeLessThanOrEqual(off.token_estimate);
  });
});
