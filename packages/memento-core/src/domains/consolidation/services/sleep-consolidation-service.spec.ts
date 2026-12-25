import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from 'vitest';
import Database from 'better-sqlite3';
import { SleepConsolidationService } from './sleep-consolidation-service.js';
import { ConsolidationRepository } from '../repositories/consolidation-repository.js';
import { ClusteringService } from './clustering-service.js';
import { SummarizationService } from './summarization-service.js';
import { JevClusterJudge, type ClusterJudgePair } from './cluster-judge.js';
import { applyConsolidationTestSchema } from '../__tests__/consolidation-test-schema.js';
import { DatabaseUtils } from '../../../shared/utils/database.js';
import { encodeFloat32Embedding } from '../../../shared/utils/embedding-serialization.js';
import type { IRelationGraph } from '../../../shared/types/relation-graph.js';
import { mcpLogger } from '../../../shared/utils/mcp-logger.js';
import { MemoryEmbeddingService } from '../../embedding/services/memory-embedding-service.js';

function insertEpisodic(
  db: Database.Database,
  id: string,
  opts?: { owner?: string | null; pinned?: boolean; importance?: number; content?: string }
) {
  const owner = opts?.owner ?? null;
  const pinned = opts?.pinned ? 1 : 0;
  const imp = opts?.importance ?? 0.5;
  const content = opts?.content ?? `body-${id}`;
  DatabaseUtils.run(
    db,
    `INSERT INTO memory_item (id, type, content, owner_id, pinned, importance, created_at) VALUES (?, 'episodic', ?, ?, ?, ?, datetime('now', '-1 day'))`,
    [id, content, owner, pinned, imp]
  );
}

function templateContent(marker: string): string {
  return `결정: ${marker} decision
근거: ${marker} reason
버린 대안: ${marker} alt
안 통한 것: ${marker} fail
다음 걸림돌: ${marker} next`;
}

function insertEmbedding(
  db: Database.Database,
  memoryId: string,
  vec: number[],
  provider = 'tfidf'
) {
  DatabaseUtils.run(
    db,
    `INSERT INTO memory_embedding (memory_id, embedding, dim, embedding_provider)
     VALUES (?, ?, ?, ?)`,
    [memoryId, encodeFloat32Embedding(vec), vec.length, provider]
  );
}

function llmSummary(content: string) {
  return { ok: true as const, content, method: 'llm' as const };
}

function episodicImportance(db: Database.Database, id: string): number {
  const row = DatabaseUtils.get(db, `SELECT importance FROM memory_item WHERE id = ?`, [id]) as {
    importance: number;
  };
  return row.importance;
}

describe('SleepConsolidationService', () => {
  let db: Database.Database;

  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv('CONSOLIDATION_SIMILARITY_THRESHOLD', '0.75');
    // 이 파일의 시험은 대부분 요약 동작을 본다. 기본값(link)은 #1627 describe 가 따로 본다.
    vi.stubEnv('CONSOLIDATION_MODE', 'summarize');
    db = new Database(':memory:');
    applyConsolidationTestSchema(db);
  });

  afterEach(() => {
    db.close();
    vi.unstubAllEnvs();
  });

  it('creates semantic, relations, and marks episodics consolidated when LLM summary succeeds', async () => {
    delete process.env.OPENAI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    const emb = [1, 0, 0, 0];
    for (let i = 0; i < 10; i++) {
      const id = `e${i}`;
      insertEpisodic(db, id, { owner: 'agent-x' });
      insertEmbedding(db, id, emb);
    }

    const summarization = new SummarizationService();
    vi.spyOn(summarization, 'summarizeCluster').mockResolvedValue(
      llmSummary('merged semantic body')
    );

    const { createRelationGraph } = await import(
      '../../../infrastructure/relation-graph-factory.js'
    );
    const svc = new SleepConsolidationService(db, {
      summarizationService: summarization,
      relationGraph: createRelationGraph(db)
    });
    const result = await svc.run({ ownerIdFilter: 'agent-x' });
    expect(result.semanticsCreated).toBe(1);
    expect(result.episodicsConsolidated).toBe(10);
    expect(result.clustersProcessed).toBe(1);

    const sem = DatabaseUtils.get(
      db,
      `SELECT id, origin_source FROM memory_item WHERE type = 'semantic' LIMIT 1`
    ) as { id: string; origin_source: string };
    expect(sem).toBeTruthy();
    const origin = JSON.parse(sem.origin_source) as {
      context: { source_episodic_ids: string[]; summarization_method: string };
    };
    expect(origin.context.source_episodic_ids).toHaveLength(10);
    expect(origin.context.summarization_method).toBe('llm');

    const semEmb = DatabaseUtils.get(
      db,
      `SELECT 1 AS ok FROM memory_embedding WHERE memory_id = ?`,
      [sem.id]
    ) as { ok: number } | undefined;
    expect(semEmb?.ok).toBe(1);

    const rel = DatabaseUtils.get(
      db,
      `SELECT COUNT(*) AS c FROM memory_relation WHERE relation_type = 'extracted_from'`
    ) as { c: number };
    expect(Number(rel.c)).toBe(10);

    const pending = DatabaseUtils.get(
      db,
      `SELECT COUNT(*) AS c FROM memory_item WHERE type = 'episodic' AND COALESCE(is_consolidated,0) = 0`
    ) as { c: number };
    expect(Number(pending.c)).toBe(0);
  });

  it('does not mark episodics when semantic insert fails (FR-003 order)', async () => {
    delete process.env.OPENAI_API_KEY;
    class FailingRepo extends ConsolidationRepository {
      insertSemanticMemory(): void {
        throw new Error('insert failed');
      }
    }
    const emb = [1, 0, 0, 0];
    for (let i = 0; i < 10; i++) {
      const id = `e${i}`;
      insertEpisodic(db, id);
      insertEmbedding(db, id, emb);
    }
    const { createRelationGraph } = await import(
      '../../../infrastructure/relation-graph-factory.js'
    );
    const svc = new SleepConsolidationService(db, {
      consolidationRepository: new FailingRepo(db),
      relationGraph: createRelationGraph(db)
    });
    const result = await svc.run({});
    expect(result.semanticsCreated).toBe(0);
    const unmarked = DatabaseUtils.get(
      db,
      `SELECT COUNT(*) AS c FROM memory_item WHERE type = 'episodic' AND COALESCE(is_consolidated,0) = 0`
    ) as { c: number };
    expect(Number(unmarked.c)).toBe(10);
  });

  it('continues other clusters when one fails (FR-009)', async () => {
    delete process.env.OPENAI_API_KEY;
    const embA = [1, 0, 0, 0];
    const embB = [0, 1, 0, 0];
    for (let i = 0; i < 5; i++) {
      insertEpisodic(db, `a${i}`, { owner: 'o1' });
      insertEmbedding(db, `a${i}`, embA);
    }
    for (let i = 0; i < 5; i++) {
      insertEpisodic(db, `b${i}`, { owner: 'o1' });
      insertEmbedding(db, `b${i}`, embB);
    }

    let calls = 0;
    const mockRg: IRelationGraph = {
      addRelation: vi.fn(async () => {
        calls++;
        if (calls === 1) {
          throw new Error('relation boom');
        }
        return 1;
      }),
      getRelations: vi.fn(),
      getRelatedMemories: vi.fn(),
      removeRelation: vi.fn(),
      updateConfidence: vi.fn(),
      detectCycle: vi.fn()
    } as unknown as IRelationGraph;

    const summarization = new SummarizationService();
    vi.spyOn(summarization, 'summarizeCluster').mockResolvedValue(llmSummary('ok summary'));

    const svc = new SleepConsolidationService(db, {
      relationGraph: mockRg,
      summarizationService: summarization
    });
    const result = await svc.run({ ownerIdFilter: 'o1' });
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.semanticsCreated).toBe(1);
  });

  it('dryRun does not persist changes', async () => {
    delete process.env.OPENAI_API_KEY;
    const emb = [1, 0, 0, 0];
    for (let i = 0; i < 10; i++) {
      insertEpisodic(db, `e${i}`);
      insertEmbedding(db, `e${i}`, emb);
    }
    const { createRelationGraph } = await import(
      '../../../infrastructure/relation-graph-factory.js'
    );
    const svc = new SleepConsolidationService(db, {
      relationGraph: createRelationGraph(db)
    });
    const result = await svc.run({ dryRun: true });
    expect(result.clustersFound).toBeGreaterThanOrEqual(1);
    expect(result.semanticsCreated).toBe(0);
    const semCount = DatabaseUtils.get(
      db,
      `SELECT COUNT(*) AS c FROM memory_item WHERE type = 'semantic'`
    ) as { c: number };
    expect(Number(semCount.c)).toBe(0);
  });

  it('second concurrent run is a no-op (skippedDueToConcurrentRun)', async () => {
    delete process.env.OPENAI_API_KEY;
    const emb = [1, 0, 0, 0];
    for (let i = 0; i < 10; i++) {
      insertEpisodic(db, `e${i}`);
      insertEmbedding(db, `e${i}`, emb);
    }
    const { createRelationGraph } = await import(
      '../../../infrastructure/relation-graph-factory.js'
    );
    const slow = new SummarizationService();
    vi.spyOn(slow, 'summarizeCluster').mockImplementation(
      () =>
        new Promise(resolve => {
          setTimeout(() => resolve(llmSummary('x')), 200);
        })
    );
    const svc = new SleepConsolidationService(db, {
      summarizationService: slow,
      relationGraph: createRelationGraph(db)
    });
    const p1 = svc.run({});
    const r2 = await svc.run({});
    expect(r2.skippedDueToConcurrentRun).toBe(true);
    expect(r2.semanticsCreated).toBe(0);
    await p1;
  });

  it('FR-002: 병합 요약이 비어 있으면 통합하지 않고 에피소딕 상태를 유지한다 (#1549)', async () => {
    vi.stubEnv('CONSOLIDATION_MERGE_SIMILARITY_THRESHOLD', '0.5');
    delete process.env.OPENAI_API_KEY;
    delete process.env.GEMINI_API_KEY;

    DatabaseUtils.run(
      db,
      `INSERT INTO memory_item (id, type, content, owner_id, origin_source, pinned, importance, created_at) VALUES ('sem_existing', 'semantic', 'base', 'agent-x', '{"tool":"sleep-consolidation","context":{}}', 0, 0.5, datetime('now'))`
    );

    const emb = [1, 0, 0, 0];
    // 병합 후보는 저장된 벡터로 찾는다. 벡터가 없으면 후보에서 빠져 이 테스트가
    // 검증하려는 "병합 요약이 빈 경우" 경로에 아예 들어가지 못한다 (#917).
    insertEmbedding(db, 'sem_existing', emb);
    for (let i = 0; i < 10; i++) {
      const id = `e${i}`;
      insertEpisodic(db, id, { owner: 'agent-x' });
      insertEmbedding(db, id, emb);
    }

    const memEmb = new MemoryEmbeddingService();
    const uni = memEmb.getUnifiedEmbeddingService();
    vi.spyOn(uni, 'generateEmbedding').mockResolvedValue({
      embedding: emb,
      provider: 'tfidf'
    });

    const summarization = new SummarizationService();
    vi.spyOn(summarization, 'summarizeCluster').mockResolvedValue(llmSummary('cluster summary'));
    vi.spyOn(summarization, 'summarizeMergeForConsolidation').mockResolvedValue({
      ok: false,
      reason: 'empty_response'
    });

    const { createRelationGraph } = await import(
      '../../../infrastructure/relation-graph-factory.js'
    );
    const svc = new SleepConsolidationService(db, {
      memoryEmbeddingService: memEmb,
      summarizationService: summarization,
      relationGraph: createRelationGraph(db)
    });
    const result = await svc.run({ ownerIdFilter: 'agent-x' });
    expect(result.semanticsMerged).toBe(0);
    expect(result.semanticsCreated).toBe(0);
    expect(result.episodicsConsolidated).toBe(0);

    const pending = DatabaseUtils.get(
      db,
      `SELECT COUNT(*) AS c FROM memory_item WHERE type = 'episodic' AND COALESCE(is_consolidated,0) = 0`
    ) as { c: number };
    expect(Number(pending.c)).toBe(10);

    const unchanged = DatabaseUtils.get(
      db,
      `SELECT content FROM memory_item WHERE id = 'sem_existing'`
    ) as { content: string };
    expect(unchanged.content).toBe('base');
  });

  it('#917: 병합 후보 수만큼 임베딩을 다시 만들지 않는다', async () => {
    vi.stubEnv('CONSOLIDATION_MERGE_SIMILARITY_THRESHOLD', '0.5');
    delete process.env.OPENAI_API_KEY;
    delete process.env.GEMINI_API_KEY;

    const emb = [1, 0, 0, 0];
    const SEMANTIC_COUNT = 20;
    for (let i = 0; i < SEMANTIC_COUNT; i++) {
      DatabaseUtils.run(
        db,
        `INSERT INTO memory_item (id, type, content, owner_id, origin_source, created_at) VALUES (?, 'semantic', ?, 'agent-x', '{"tool":"sleep-consolidation","context":{}}', datetime('now'))`,
        [`sem_${i}`, `base-${i}`]
      );
      insertEmbedding(db, `sem_${i}`, emb);
    }
    for (let i = 0; i < 10; i++) {
      const id = `e${i}`;
      insertEpisodic(db, id, { owner: 'agent-x' });
      insertEmbedding(db, id, emb);
    }

    const memEmb = new MemoryEmbeddingService();
    const uni = memEmb.getUnifiedEmbeddingService();
    const generateEmbedding = vi.spyOn(uni, 'generateEmbedding').mockResolvedValue({
      embedding: emb,
      provider: 'tfidf'
    } as never);

    const { createRelationGraph } = await import(
      '../../../infrastructure/relation-graph-factory.js'
    );
    const summarization = new SummarizationService();
    vi.spyOn(summarization, 'summarizeCluster').mockResolvedValue(llmSummary('cluster summary'));
    const svc = new SleepConsolidationService(db, {
      memoryEmbeddingService: memEmb,
      summarizationService: summarization,
      relationGraph: createRelationGraph(db)
    });
    await svc.run({ ownerIdFilter: 'agent-x' });

    // 예전 구현은 클러스터마다 후보 수만큼 generateEmbedding 을 돌려 22회였다.
    // 남는 호출은 요약 벡터 1회와 결과 시맨틱 저장 1회뿐이고, 후보 수와 무관하다.
    expect(generateEmbedding.mock.calls.length).toBe(2);
  });

  it('passes the current embedding provider when loading native vectors for clustering (#1226)', async () => {
    const emb = [1, 0, 0, 0];
    insertEpisodic(db, 'e1', { owner: 'agent-x' });
    insertEpisodic(db, 'e2', { owner: 'agent-x' });
    insertEmbedding(db, 'e1', emb, 'tfidf');
    insertEmbedding(db, 'e2', emb, 'tfidf');

    const memEmb = new MemoryEmbeddingService();
    const uni = memEmb.getUnifiedEmbeddingService();
    const getCurrentProviderName = vi.spyOn(uni, 'getCurrentProviderName');

    const svc = new SleepConsolidationService(db, {
      memoryEmbeddingService: memEmb
    });

    getCurrentProviderName.mockReturnValue('minilm');
    const mismatched = await svc.run({ dryRun: true, ownerIdFilter: 'agent-x' });
    expect(mismatched.clustersFound).toBe(0);

    getCurrentProviderName.mockReturnValue('tfidf');
    const matched = await svc.run({ dryRun: true, ownerIdFilter: 'agent-x' });
    expect(matched.clustersFound).toBe(1);
  });

  describe('#1225: label-free clustering embeddings', () => {
    const emb = [1, 0, 0, 0];
    const provider = 'tfidf';

    function setupService() {
      const memEmb = new MemoryEmbeddingService();
      const uni = memEmb.getUnifiedEmbeddingService();
      const getCurrentProviderName = vi.spyOn(uni, 'getCurrentProviderName');
      getCurrentProviderName.mockReturnValue(provider);
      const svc = new SleepConsolidationService(db, {
        memoryEmbeddingService: memEmb
      });
      return { memEmb, uni, svc, getCurrentProviderName };
    }

    it('T1: template pair splits when re-embedding yields orthogonal vectors', async () => {
      insertEpisodic(db, 'e1', { owner: 'agent-x', content: templateContent('alpha') });
      insertEpisodic(db, 'e2', { owner: 'agent-x', content: templateContent('beta') });
      insertEmbedding(db, 'e1', emb, provider);
      insertEmbedding(db, 'e2', emb, provider);

      const { uni, svc } = setupService();
      const generateEmbedding = vi.spyOn(uni, 'generateEmbedding').mockImplementation(async text => {
        const vec = text.includes('alpha') ? [1, 0, 0, 0] : [0, 1, 0, 0];
        return { embedding: vec, provider };
      });

      const result = await svc.run({ dryRun: true, ownerIdFilter: 'agent-x' });
      expect(result.clustersFound).toBe(0);
      expect(generateEmbedding).toHaveBeenCalled();
      for (const [text] of generateEmbedding.mock.calls) {
        expect(text).not.toContain('결정:');
      }
    });

    it('T2: non-template pair keeps stored vectors and does not re-embed for clustering', async () => {
      insertEpisodic(db, 'e1', { owner: 'agent-x', content: 'alpha plain body' });
      insertEpisodic(db, 'e2', { owner: 'agent-x', content: 'beta plain body' });
      insertEmbedding(db, 'e1', emb, provider);
      insertEmbedding(db, 'e2', emb, provider);

      const { uni, svc } = setupService();
      const generateEmbedding = vi.spyOn(uni, 'generateEmbedding');

      const result = await svc.run({ dryRun: true, ownerIdFilter: 'agent-x' });
      expect(result.clustersFound).toBe(1);
      expect(generateEmbedding).not.toHaveBeenCalled();
    });

    it('T3: provider mismatch keeps stored vector and clusters', async () => {
      insertEpisodic(db, 'e1', { owner: 'agent-x', content: templateContent('alpha') });
      insertEpisodic(db, 'e2', { owner: 'agent-x', content: templateContent('beta') });
      insertEmbedding(db, 'e1', emb, provider);
      insertEmbedding(db, 'e2', emb, provider);

      const { uni, svc } = setupService();
      const otherProvider = 'other-provider';
      vi.spyOn(uni, 'generateEmbedding').mockImplementation(async text => {
        const vec = text.includes('alpha') ? [1, 0, 0, 0] : [0, 1, 0, 0];
        return { embedding: vec, provider: otherProvider };
      });

      const result = await svc.run({ dryRun: true, ownerIdFilter: 'agent-x' });
      expect(result.clustersFound).toBe(1);
    });

    it('T5: dimension mismatch keeps stored vector and clusters', async () => {
      insertEpisodic(db, 'e1', { owner: 'agent-x', content: templateContent('alpha') });
      insertEpisodic(db, 'e2', { owner: 'agent-x', content: templateContent('beta') });
      insertEmbedding(db, 'e1', emb, provider);
      insertEmbedding(db, 'e2', emb, provider);

      const { uni, svc } = setupService();
      vi.spyOn(uni, 'generateEmbedding').mockImplementation(async text => {
        const vec = text.includes('alpha') ? [1, 0, 0] : [0, 1, 0];
        return { embedding: vec, provider };
      });

      const result = await svc.run({ dryRun: true, ownerIdFilter: 'agent-x' });
      expect(result.clustersFound).toBe(1);
    });

    it('#1771: a second run over unchanged candidates does not re-embed, a changed one does', async () => {
      insertEpisodic(db, 'e1', { owner: 'agent-x', content: templateContent('alpha') });
      insertEpisodic(db, 'e2', { owner: 'agent-x', content: templateContent('beta') });
      insertEmbedding(db, 'e1', emb, provider);
      insertEmbedding(db, 'e2', emb, provider);

      const { uni, svc } = setupService();
      const generateEmbedding = vi.spyOn(uni, 'generateEmbedding').mockImplementation(async text => {
        const vec = text.includes('alpha') ? [1, 0, 0, 0] : [0, 1, 0, 0];
        return { embedding: vec, provider };
      });

      const first = await svc.run({ dryRun: true, ownerIdFilter: 'agent-x' });
      expect(generateEmbedding).toHaveBeenCalledTimes(2);
      const second = await svc.run({ dryRun: true, ownerIdFilter: 'agent-x' });
      expect(generateEmbedding).toHaveBeenCalledTimes(2);
      expect(second.clustersFound).toBe(first.clustersFound);

      db.prepare('UPDATE memory_item SET content = ? WHERE id = ?').run(templateContent('alpha gamma'), 'e1');
      await svc.run({ dryRun: true, ownerIdFilter: 'agent-x' });
      expect(generateEmbedding).toHaveBeenCalledTimes(3);
    });

    it('#1972: a service created after a restart reads the stored vectors and embeds nothing', async () => {
      insertEpisodic(db, 'e1', { owner: 'agent-x', content: templateContent('alpha') });
      insertEpisodic(db, 'e2', { owner: 'agent-x', content: templateContent('beta') });
      insertEmbedding(db, 'e1', emb, provider);
      insertEmbedding(db, 'e2', emb, provider);
      const embedAlphaBeta = async (text: string) => ({
        embedding: text.includes('alpha') ? [1, 0, 0, 0] : [0, 1, 0, 0],
        provider
      });

      const before = setupService();
      const firstEmbed = vi.spyOn(before.uni, 'generateEmbedding').mockImplementation(embedAlphaBeta);
      const first = await before.svc.run({ dryRun: true, ownerIdFilter: 'agent-x' });
      expect(firstEmbed).toHaveBeenCalledTimes(2);

      const after = setupService();
      const secondEmbed = vi.spyOn(after.uni, 'generateEmbedding').mockImplementation(embedAlphaBeta);
      const second = await after.svc.run({ dryRun: true, ownerIdFilter: 'agent-x' });
      expect(secondEmbed).not.toHaveBeenCalled();
      expect(second.clustersFound).toBe(first.clustersFound);
    });

    it('#1972: a stored vector of changed content is embedded again', async () => {
      insertEpisodic(db, 'e1', { owner: 'agent-x', content: templateContent('alpha') });
      insertEmbedding(db, 'e1', emb, provider);
      const embedOnes = async () => ({ embedding: [1, 0, 0, 0], provider });

      const before = setupService();
      vi.spyOn(before.uni, 'generateEmbedding').mockImplementation(embedOnes);
      await before.svc.run({ dryRun: true, ownerIdFilter: 'agent-x' });

      db.prepare('UPDATE memory_item SET content = ? WHERE id = ?').run(templateContent('alpha gamma'), 'e1');
      const after = setupService();
      const embed = vi.spyOn(after.uni, 'generateEmbedding').mockImplementation(embedOnes);
      await after.svc.run({ dryRun: true, ownerIdFilter: 'agent-x' });
      expect(embed).toHaveBeenCalledTimes(1);
    });

    it('#1972: a full run drops the stored vector of a memory that left the candidates', async () => {
      insertEpisodic(db, 'e1', { owner: 'agent-x', content: templateContent('alpha') });
      insertEpisodic(db, 'e2', { owner: 'agent-x', content: templateContent('beta') });
      insertEmbedding(db, 'e1', emb, provider);
      insertEmbedding(db, 'e2', emb, provider);
      const { uni, svc } = setupService();
      vi.spyOn(uni, 'generateEmbedding').mockImplementation(async text => ({
        embedding: text.includes('alpha') ? [1, 0, 0, 0] : [0, 1, 0, 0],
        provider
      }));
      await svc.run({ dryRun: true });
      expect(db.prepare('SELECT memory_id FROM consolidation_label_free_vector ORDER BY memory_id').all()).toEqual([
        { memory_id: 'e1' },
        { memory_id: 'e2' }
      ]);

      db.prepare('UPDATE memory_item SET is_consolidated = 1 WHERE id = ?').run('e2');
      await svc.run({ dryRun: true });

      expect(db.prepare('SELECT memory_id FROM consolidation_label_free_vector').all()).toEqual([{ memory_id: 'e1' }]);
    });

    it('#1972: a candidate whose body is no longer a template loses its stored vector', async () => {
      insertEpisodic(db, 'e1', { owner: 'agent-x', content: templateContent('alpha') });
      insertEmbedding(db, 'e1', emb, provider);
      const before = setupService();
      vi.spyOn(before.uni, 'generateEmbedding').mockImplementation(async () => ({ embedding: [1, 0, 0, 0], provider }));
      await before.svc.run({ dryRun: true, ownerIdFilter: 'agent-x' });
      expect(db.prepare('SELECT COUNT(*) AS n FROM consolidation_label_free_vector').get()).toEqual({ n: 1 });

      db.prepare('UPDATE memory_item SET content = ? WHERE id = ?').run('plain text without labels', 'e1');
      const after = setupService();
      vi.spyOn(after.uni, 'generateEmbedding').mockImplementation(async () => ({ embedding: [1, 0, 0, 0], provider }));
      await after.svc.run({ dryRun: true, ownerIdFilter: 'agent-x' });

      expect(db.prepare('SELECT COUNT(*) AS n FROM consolidation_label_free_vector').get()).toEqual({ n: 0 });
    });

    it('#1972: vectors are saved while a long first run is still embedding', async () => {
      for (let i = 0; i < 205; i++) {
        insertEpisodic(db, `e${i}`, { owner: 'agent-x', content: templateContent(`topic ${i}`) });
        insertEmbedding(db, `e${i}`, emb, provider);
      }
      db.prepare("UPDATE memory_item SET created_at = datetime(created_at, '+1 second') WHERE id = 'e204'").run();
      const { uni, svc } = setupService();
      let callCount = 0;
      let savedMidRun = -1;
      vi.spyOn(uni, 'generateEmbedding').mockImplementation(async () => {
        callCount++;
        if (callCount === 205) {
          savedMidRun = (db.prepare('SELECT COUNT(*) AS n FROM consolidation_label_free_vector').get() as { n: number }).n;
        }
        return { embedding: [1, 0, 0, 0], provider };
      });

      await svc.run({ dryRun: true, ownerIdFilter: 'agent-x' });

      expect(savedMidRun).toBe(200);
      expect(db.prepare('SELECT COUNT(*) AS n FROM consolidation_label_free_vector').get()).toEqual({ n: 205 });
    });

    it('#1972: when the vector table is unreadable the run still embeds and clusters', async () => {
      insertEpisodic(db, 'e1', { owner: 'agent-x', content: templateContent('alpha') });
      insertEpisodic(db, 'e2', { owner: 'agent-x', content: templateContent('beta') });
      insertEmbedding(db, 'e1', emb, provider);
      insertEmbedding(db, 'e2', emb, provider);
      db.exec('DROP TABLE consolidation_label_free_vector');
      const { uni, svc } = setupService();
      const generateEmbedding = vi.spyOn(uni, 'generateEmbedding').mockImplementation(async text => ({
        embedding: text.includes('alpha') ? [1, 0, 0, 0] : [0, 1, 0, 0],
        provider
      }));

      const result = await svc.run({ dryRun: true, ownerIdFilter: 'agent-x' });

      expect(generateEmbedding).toHaveBeenCalledTimes(2);
      expect(result.clustersFound).toBe(0);
    });

    it('#1771: an owner-filtered run keeps the cached vectors of other memories', async () => {
      insertEpisodic(db, 'e1', { owner: 'agent-x', content: templateContent('alpha') });
      insertEpisodic(db, 'e2', { owner: 'agent-y', content: templateContent('beta') });
      insertEmbedding(db, 'e1', emb, provider);
      insertEmbedding(db, 'e2', emb, provider);

      const { uni, svc } = setupService();
      const generateEmbedding = vi.spyOn(uni, 'generateEmbedding').mockImplementation(async text => {
        const vec = text.includes('alpha') ? [1, 0, 0, 0] : [0, 1, 0, 0];
        return { embedding: vec, provider };
      });

      await svc.run({ dryRun: true });
      expect(generateEmbedding).toHaveBeenCalledTimes(2);
      await svc.run({ dryRun: true, ownerIdFilter: 'agent-x' });
      await svc.run({ dryRun: true });
      expect(generateEmbedding).toHaveBeenCalledTimes(2);
    });

    it('#1795: first run after restart keeps the vectors once the embedding result names the provider', async () => {
      insertEpisodic(db, 'e1', { owner: 'agent-x', content: templateContent('alpha') });
      insertEpisodic(db, 'e2', { owner: 'agent-x', content: templateContent('beta') });
      insertEmbedding(db, 'e1', emb, provider);
      insertEmbedding(db, 'e2', emb, provider);

      const { uni, svc, getCurrentProviderName } = setupService();
      getCurrentProviderName.mockReturnValue(null);
      const generateEmbedding = vi.spyOn(uni, 'generateEmbedding').mockImplementation(async text => {
        getCurrentProviderName.mockReturnValue(provider);
        const vec = text.includes('alpha') ? [1, 0, 0, 0] : [0, 1, 0, 0];
        return { embedding: vec, provider };
      });

      await svc.run({ dryRun: true, ownerIdFilter: 'agent-x' });
      expect(generateEmbedding).toHaveBeenCalledTimes(2);
      await svc.run({ dryRun: true, ownerIdFilter: 'agent-x' });
      expect(generateEmbedding).toHaveBeenCalledTimes(2);
    });

    it('#1795: once the first result names the provider, a later candidate from another provider keeps its stored vector', async () => {
      insertEpisodic(db, 'e1', { owner: 'agent-x', content: templateContent('alpha') });
      insertEpisodic(db, 'e2', { owner: 'agent-x', content: templateContent('beta') });
      insertEmbedding(db, 'e1', emb, provider);
      insertEmbedding(db, 'e2', emb, provider);

      const { uni, svc, getCurrentProviderName } = setupService();
      getCurrentProviderName.mockReturnValue(null);
      let callCount = 0;
      vi.spyOn(uni, 'generateEmbedding').mockImplementation(async () => {
        callCount++;
        return callCount === 1 ? { embedding: [1, 0, 0, 0], provider } : { embedding: [0, 1, 0, 0], provider: 'other-provider' };
      });
      db.prepare("UPDATE memory_item SET created_at = datetime(created_at, '+1 second') WHERE id = 'e2'").run();

      const result = await svc.run({ dryRun: true, ownerIdFilter: 'agent-x' });
      expect(callCount).toBe(2);
      expect(result.clustersFound).toBe(1);
    });

    it('#1795: a provider change after the first run still discards the kept vectors', async () => {
      insertEpisodic(db, 'e1', { owner: 'agent-x', content: templateContent('alpha') });
      insertEmbedding(db, 'e1', emb, provider);
      insertEmbedding(db, 'e1', emb, 'other-provider');

      const { uni, svc, getCurrentProviderName } = setupService();
      getCurrentProviderName.mockReturnValue(null);
      const generateEmbedding = vi.spyOn(uni, 'generateEmbedding').mockImplementation(async () => {
        getCurrentProviderName.mockReturnValue(provider);
        return { embedding: [1, 0, 0, 0], provider };
      });

      await svc.run({ dryRun: true, ownerIdFilter: 'agent-x' });
      getCurrentProviderName.mockReturnValue('other-provider');
      generateEmbedding.mockImplementation(async () => ({ embedding: [1, 0, 0, 0], provider: 'other-provider' }));
      await svc.run({ dryRun: true, ownerIdFilter: 'agent-x' });
      expect(generateEmbedding).toHaveBeenCalledTimes(2);
    });

    it('#1771: without a known provider the re-embedded vector is not kept for later runs', async () => {
      insertEpisodic(db, 'e1', { owner: 'agent-x', content: templateContent('alpha') });
      insertEpisodic(db, 'e2', { owner: 'agent-x', content: templateContent('beta') });
      insertEmbedding(db, 'e1', emb, provider);
      insertEmbedding(db, 'e2', emb, provider);

      const { uni, svc, getCurrentProviderName } = setupService();
      getCurrentProviderName.mockReturnValue(null);
      const generateEmbedding = vi.spyOn(uni, 'generateEmbedding').mockImplementation(async text => {
        const vec = text.includes('alpha') ? [1, 0, 0, 0] : [0, 1, 0, 0];
        return { embedding: vec };
      });

      await svc.run({ dryRun: true, ownerIdFilter: 'agent-x' });
      await svc.run({ dryRun: true, ownerIdFilter: 'agent-x' });
      expect(generateEmbedding).toHaveBeenCalledTimes(4);
    });

    it('T4: re-embed failure keeps stored vector and clusters', async () => {
      insertEpisodic(db, 'e1', { owner: 'agent-x', content: templateContent('alpha') });
      insertEpisodic(db, 'e2', { owner: 'agent-x', content: templateContent('beta') });
      insertEmbedding(db, 'e1', emb, provider);
      insertEmbedding(db, 'e2', emb, provider);

      const { uni, svc } = setupService();
      vi.spyOn(uni, 'generateEmbedding').mockRejectedValue(new Error('embed failed'));

      const result = await svc.run({ dryRun: true, ownerIdFilter: 'agent-x' });
      expect(result.clustersFound).toBe(1);
    });
  });

  describe('#1225: cluster judge', () => {
    const emb = [1, 0, 0, 0];
    const provider = 'tfidf';
    const judged = (...scores: number[]) => scores.map(score => ({ score, cacheHit: false }));

    function spyOnDeferredWarnings(): () => unknown[] {
      const logServer = vi.spyOn(mcpLogger, 'logServer');
      onTestFinished(() => {
        logServer.mockRestore();
      });
      return () =>
        logServer.mock.calls
          .filter(([level, message]) => level === 'warn' && message === 'Consolidation judge: clusters deferred')
          .map(([, , data]) => data);
    }

    async function setupTripleCluster(extra?: {
      summarizationService?: SummarizationService;
    }) {
      insertEpisodic(db, 'e0', { owner: 'agent-x', content: 'topic seed body' });
      insertEpisodic(db, 'e1', { owner: 'agent-x', content: 'topic member one' });
      insertEpisodic(db, 'e2', { owner: 'agent-x', content: 'topic member two' });
      for (const id of ['e0', 'e1', 'e2']) {
        insertEmbedding(db, id, emb, provider);
      }

      const memEmb = new MemoryEmbeddingService();
      const uni = memEmb.getUnifiedEmbeddingService();
      vi.spyOn(uni, 'getCurrentProviderName').mockReturnValue(provider);

      const clusterJudge = { scorePairs: vi.fn() };
      const { createRelationGraph } = await import(
        '../../../infrastructure/relation-graph-factory.js'
      );
      const svc = new SleepConsolidationService(db, {
        memoryEmbeddingService: memEmb,
        relationGraph: createRelationGraph(db),
        clusterJudge,
        summarizationService: extra?.summarizationService
      });
      return { svc, clusterJudge, memEmb };
    }

    it('J1: rejects a cluster member below threshold', async () => {
      const { svc, clusterJudge } = await setupTripleCluster();
      clusterJudge.scorePairs.mockResolvedValue(judged(0.9, 0.1));

      const result = await svc.run({ dryRun: true, ownerIdFilter: 'agent-x' });
      expect(result.clustersFound).toBe(1);
      expect(clusterJudge.scorePairs).toHaveBeenCalledTimes(1);
      const pairs = clusterJudge.scorePairs.mock.calls[0]![0] as Array<{ a: string; b: string }>;
      expect(pairs).toHaveLength(2);
      expect(pairs.every(p => p.a === 'topic seed body')).toBe(true);
    });

    it('#1668: second run over unchanged clusters sends no pair to Jev', async () => {
      const { svc, clusterJudge } = await setupTripleCluster();
      const fetchMock = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
        const { state } = JSON.parse(String(init?.body)) as { state: Record<string, string> };
        const answers = { q0: { noul: state.b0 === 'topic member one' ? 0.9 : 0.1 } };
        return new Response(JSON.stringify({ answers }), { status: 200 });
      });
      vi.stubGlobal('fetch', fetchMock);
      const jev = new JevClusterJudge({ apiKey: 'key' });
      clusterJudge.scorePairs.mockImplementation((pairs: ClusterJudgePair[]) => jev.scorePairs(pairs));

      try {
        const first = await svc.run({ dryRun: true, ownerIdFilter: 'agent-x' });
        const second = await svc.run({ dryRun: true, ownerIdFilter: 'agent-x' });

        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(clusterJudge.scorePairs).toHaveBeenCalledTimes(2);
        expect(first.clustersFound).toBe(1);
        expect(second.clustersFound).toBe(1);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it.each([
      ['500', 500, {}],
      ['429', 429, {}],
      ['a 200 without an answer', 200, { answers: {} }]
    ])('#1831: a member whose request got %s is asked again in the next run', async (_name, status, failure) => {
      vi.stubEnv('CONSOLIDATION_MODE', 'link');
      const { svc, clusterJudge } = await setupTripleCluster();
      let failing = true;
      const asked: string[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
          const { state } = JSON.parse(String(init?.body)) as { state: { b0: string } };
          asked.push(state.b0);
          const body = failing && state.b0 === 'topic member two' ? failure : { answers: { q0: { noul: 0.9 } } };
          const responseStatus = failing && state.b0 === 'topic member two' ? status : 200;
          return new Response(JSON.stringify(body), { status: responseStatus });
        })
      );
      const jev = new JevClusterJudge({ apiKey: 'key' });
      clusterJudge.scorePairs.mockImplementation((pairs: ClusterJudgePair[]) => jev.scorePairs(pairs));
      const deferredWarnings = spyOnDeferredWarnings();
      const consolidated = () =>
        (
          DatabaseUtils.all(db, `SELECT id FROM memory_item WHERE COALESCE(is_consolidated, 0) = 1 ORDER BY id`) as {
            id: string;
          }[]
        ).map(row => row.id);

      try {
        await svc.run({ ownerIdFilter: 'agent-x' });
        expect(consolidated()).toEqual([]);
        expect(deferredWarnings()).toEqual([{ deferredClusters: 1, unjudgedMembers: 1 }]);

        failing = false;
        asked.length = 0;
        await svc.run({ ownerIdFilter: 'agent-x' });
        expect(asked).toEqual(['topic member two']);
        expect(consolidated()).toEqual(['e0', 'e1', 'e2']);
        expect(deferredWarnings()).toHaveLength(1);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('#1831: a deferred cluster does not hold back the others', async () => {
      const { svc, clusterJudge } = await setupTripleCluster();
      insertEpisodic(db, 'f0', { owner: 'agent-x', content: 'other seed body' });
      insertEpisodic(db, 'f1', { owner: 'agent-x', content: 'other member' });
      for (const id of ['f0', 'f1']) {
        insertEmbedding(db, id, [0, 1, 0, 0], provider);
      }
      clusterJudge.scorePairs.mockImplementation(async (pairs: ClusterJudgePair[]) =>
        judged(...pairs.map(pair => (pair.b === 'topic member two' ? Number.NaN : 0.9)))
      );

      const deferredWarnings = spyOnDeferredWarnings();

      const result = await svc.run({ dryRun: true, ownerIdFilter: 'agent-x' });
      expect(result.clustersFound).toBe(1);
      expect(deferredWarnings()).toEqual([{ deferredClusters: 1, unjudgedMembers: 1 }]);
    });

    it('#1831: one warning counts every deferred cluster and unjudged member, and rejections are not counted', async () => {
      const { svc, clusterJudge } = await setupTripleCluster();
      insertEpisodic(db, 'f0', { owner: 'agent-x', content: 'other seed body' });
      insertEpisodic(db, 'f1', { owner: 'agent-x', content: 'other member' });
      insertEpisodic(db, 'g0', { owner: 'agent-x', content: 'rejected seed body' });
      insertEpisodic(db, 'g1', { owner: 'agent-x', content: 'rejected member' });
      for (const [id, vec] of [
        ['f0', [0, 1, 0, 0]],
        ['f1', [0, 1, 0, 0]],
        ['g0', [0, 0, 1, 0]],
        ['g1', [0, 0, 1, 0]]
      ] as const) {
        insertEmbedding(db, id, [...vec], provider);
      }
      clusterJudge.scorePairs.mockImplementation(async (pairs: ClusterJudgePair[]) =>
        judged(...pairs.map(pair => (pair.a === 'rejected seed body' ? 0.1 : Number.NaN)))
      );
      const deferredWarnings = spyOnDeferredWarnings();

      await svc.run({ dryRun: true, ownerIdFilter: 'agent-x' });
      expect(deferredWarnings()).toEqual([{ deferredClusters: 2, unjudgedMembers: 3 }]);
    });

    it('J2: fail-closed when judge returns NaN', async () => {
      const { svc, clusterJudge } = await setupTripleCluster();
      clusterJudge.scorePairs.mockResolvedValue(judged(Number.NaN, Number.NaN));

      const result = await svc.run({ dryRun: true, ownerIdFilter: 'agent-x' });
      expect(result.clustersFound).toBe(0);
      expect(result.judgeDeferredClusters).toBe(1);
    });

    it('J3: non-dry run consolidates accepted members only', async () => {
      delete process.env.OPENAI_API_KEY;
      delete process.env.GEMINI_API_KEY;
      const summarization = new SummarizationService();
      vi.spyOn(summarization, 'summarizeCluster').mockResolvedValue(llmSummary('topic summary'));
      const { svc, clusterJudge } = await setupTripleCluster({ summarizationService: summarization });
      clusterJudge.scorePairs.mockResolvedValue(judged(0.9, 0.1));

      const result = await svc.run({ ownerIdFilter: 'agent-x' });
      expect(result.episodicsConsolidated).toBe(2);
      const e2 = DatabaseUtils.get(
        db,
        `SELECT COALESCE(is_consolidated, 0) AS c FROM memory_item WHERE id = 'e2'`
      ) as { c: number };
      expect(Number(e2.c)).toBe(0);
    });

    it('#1627: link mode links exactly the pairs the judge accepted, even when a member is more important', async () => {
      vi.stubEnv('CONSOLIDATION_MODE', 'link');
      const { svc, clusterJudge } = await setupTripleCluster();
      insertEpisodic(db, 'e3', { owner: 'agent-x', content: 'topic member three' });
      insertEmbedding(db, 'e3', emb, provider);
      DatabaseUtils.run(db, `UPDATE memory_item SET importance = 0.95 WHERE id = 'e1'`);
      clusterJudge.scorePairs.mockResolvedValue(judged(0.9, 0.1, 0.9));

      await svc.run({ ownerIdFilter: 'agent-x' });

      expect(clusterJudge.scorePairs.mock.calls[0]![0]).toEqual([
        { a: 'topic seed body', b: 'topic member one' },
        { a: 'topic seed body', b: 'topic member two' },
        { a: 'topic seed body', b: 'topic member three' }
      ]);
      expect(
        DatabaseUtils.all(
          db,
          `SELECT source_id, target_id FROM memory_relation WHERE relation_type = 'REFERENCES' ORDER BY source_id`
        )
      ).toEqual([
        { source_id: 'e1', target_id: 'e0' },
        { source_id: 'e3', target_id: 'e0' }
      ]);
    });

    it('J4: without judge all three members cluster', async () => {
      insertEpisodic(db, 'e0', { owner: 'agent-x', content: 'topic seed body' });
      insertEpisodic(db, 'e1', { owner: 'agent-x', content: 'topic member one' });
      insertEpisodic(db, 'e2', { owner: 'agent-x', content: 'topic member two' });
      for (const id of ['e0', 'e1', 'e2']) {
        insertEmbedding(db, id, emb, provider);
      }

      const memEmb = new MemoryEmbeddingService();
      const uni = memEmb.getUnifiedEmbeddingService();
      vi.spyOn(uni, 'getCurrentProviderName').mockReturnValue(provider);

      const svc = new SleepConsolidationService(db, { memoryEmbeddingService: memEmb });
      const result = await svc.run({ dryRun: true, ownerIdFilter: 'agent-x' });
      expect(result.clustersFound).toBe(1);
    });

    async function setupMergeScenario(clusterJudge: { scorePairs: ReturnType<typeof vi.fn> }) {
      vi.stubEnv('CONSOLIDATION_MERGE_SIMILARITY_THRESHOLD', '0.5');
      delete process.env.OPENAI_API_KEY;
      delete process.env.GEMINI_API_KEY;

      DatabaseUtils.run(
        db,
        `INSERT INTO memory_item (id, type, content, owner_id, origin_source, pinned, importance, created_at) VALUES ('sem_existing', 'semantic', 'base', 'agent-x', '{"tool":"sleep-consolidation","context":{}}', 0, 0.5, datetime('now'))`
      );
      insertEmbedding(db, 'sem_existing', emb, provider);

      for (let i = 0; i < 10; i++) {
        const id = `e${i}`;
        insertEpisodic(db, id, { owner: 'agent-x' });
        insertEmbedding(db, id, emb, provider);
      }

      const memEmb = new MemoryEmbeddingService();
      const uni = memEmb.getUnifiedEmbeddingService();
      vi.spyOn(uni, 'getCurrentProviderName').mockReturnValue(provider);
      vi.spyOn(uni, 'generateEmbedding').mockResolvedValue({
        embedding: emb,
        provider
      });

      const summarization = new SummarizationService();
      vi.spyOn(summarization, 'summarizeCluster').mockResolvedValue(llmSummary('cluster summary'));
      vi.spyOn(summarization, 'summarizeMergeForConsolidation').mockResolvedValue(
        llmSummary('merged summary')
      );

      const { createRelationGraph } = await import(
        '../../../infrastructure/relation-graph-factory.js'
      );
      const svc = new SleepConsolidationService(db, {
        memoryEmbeddingService: memEmb,
        summarizationService: summarization,
        relationGraph: createRelationGraph(db),
        clusterJudge
      });
      return { svc };
    }

    it('J5: rejects merge target below threshold and creates new semantic', async () => {
      const clusterJudge = {
        scorePairs: vi.fn().mockImplementation(async (pairs: Array<{ a: string; b: string }>) => {
          if (pairs.length === 1 && pairs[0]!.b === 'base') {
            return judged(0.2);
          }
          return judged(...pairs.map(() => 0.9));
        })
      };
      const { svc } = await setupMergeScenario(clusterJudge);

      const result = await svc.run({ ownerIdFilter: 'agent-x' });
      expect(result.semanticsMerged).toBe(0);
      expect(result.semanticsCreated).toBe(1);
      const unchanged = DatabaseUtils.get(
        db,
        `SELECT content FROM memory_item WHERE id = 'sem_existing'`
      ) as { content: string };
      expect(unchanged.content).toBe('base');
    });

    it('J6: accepts merge target above threshold', async () => {
      const clusterJudge = {
        scorePairs: vi.fn().mockImplementation(async (pairs: Array<{ a: string; b: string }>) => {
          if (pairs.length === 1 && pairs[0]!.b === 'base') {
            return judged(0.9);
          }
          return judged(...pairs.map(() => 0.9));
        })
      };
      const { svc } = await setupMergeScenario(clusterJudge);

      const result = await svc.run({ ownerIdFilter: 'agent-x' });
      expect(result.semanticsMerged).toBe(1);
    });
  });

  describe('#1231: merge target and relations', () => {
    const emb = [1, 0, 0, 0];
    const provider = 'tfidf';
    const sleepOrigin = '{"tool":"sleep-consolidation","context":{}}';

    async function setupMergeRun() {
      vi.stubEnv('CONSOLIDATION_MERGE_SIMILARITY_THRESHOLD', '0.5');
      delete process.env.OPENAI_API_KEY;
      delete process.env.GEMINI_API_KEY;

      for (let i = 0; i < 10; i++) {
        const id = `e${i}`;
        insertEpisodic(db, id, { owner: 'agent-x' });
        insertEmbedding(db, id, emb, provider);
      }

      const memEmb = new MemoryEmbeddingService();
      const uni = memEmb.getUnifiedEmbeddingService();
      vi.spyOn(uni, 'getCurrentProviderName').mockReturnValue(provider);
      vi.spyOn(uni, 'generateEmbedding').mockResolvedValue({
        embedding: emb,
        provider
      });

      const summarization = new SummarizationService();
      vi.spyOn(summarization, 'summarizeCluster').mockResolvedValue(llmSummary('cluster summary'));
      vi.spyOn(summarization, 'summarizeMergeForConsolidation').mockResolvedValue(
        llmSummary('merged summary')
      );

      const { createRelationGraph } = await import(
        '../../../infrastructure/relation-graph-factory.js'
      );
      const relationGraph = createRelationGraph(db);

      const svc = new SleepConsolidationService(db, {
        memoryEmbeddingService: memEmb,
        summarizationService: summarization,
        relationGraph
      });
      return { svc, relationGraph };
    }

    it('M1 triple semantic is not a merge target', async () => {
      DatabaseUtils.run(
        db,
        `INSERT INTO memory_item (id, type, content, owner_id, origin_source, pinned, importance, created_at) VALUES ('sem_triple', 'semantic', 'triple sentence', 'agent-x', '{"tool":"extract_triples"}', 0, 0.5, datetime('now'))`
      );
      insertEmbedding(db, 'sem_triple', emb, provider);

      const { svc } = await setupMergeRun();
      const result = await svc.run({ ownerIdFilter: 'agent-x' });

      expect(result.semanticsMerged).toBe(0);
      expect(result.semanticsCreated).toBe(1);
      const unchanged = DatabaseUtils.get(
        db,
        `SELECT content FROM memory_item WHERE id = 'sem_triple'`
      ) as { content: string };
      expect(unchanged.content).toBe('triple sentence');
    });

    it('M2 existing relation does not fail the merge', async () => {
      DatabaseUtils.run(
        db,
        `INSERT INTO memory_item (id, type, content, owner_id, origin_source, pinned, importance, created_at) VALUES ('sem_existing', 'semantic', 'base', 'agent-x', ?, 0, 0.5, datetime('now'))`,
        [sleepOrigin]
      );
      insertEmbedding(db, 'sem_existing', emb, provider);

      const { svc, relationGraph } = await setupMergeRun();
      await relationGraph.addRelation('sem_existing', 'e0', 'extracted_from', {
        confidence: 0.75,
        allowCyclic: true
      });

      const result = await svc.run({ ownerIdFilter: 'agent-x' });

      expect(result.errors).toEqual([]);
      expect(result.semanticsMerged).toBe(1);
      const pending = DatabaseUtils.get(
        db,
        `SELECT COUNT(*) AS c FROM memory_item WHERE type = 'episodic' AND COALESCE(is_consolidated,0) = 0`
      ) as { c: number };
      expect(Number(pending.c)).toBe(0);
    });

    it('M3 other relation errors still abort', async () => {
      vi.stubEnv('CONSOLIDATION_MERGE_SIMILARITY_THRESHOLD', '0.5');
      delete process.env.OPENAI_API_KEY;
      delete process.env.GEMINI_API_KEY;

      for (let i = 0; i < 10; i++) {
        const id = `e${i}`;
        insertEpisodic(db, id, { owner: 'agent-x' });
        insertEmbedding(db, id, emb, provider);
      }

      const memEmb = new MemoryEmbeddingService();
      const uni = memEmb.getUnifiedEmbeddingService();
      vi.spyOn(uni, 'getCurrentProviderName').mockReturnValue(provider);
      vi.spyOn(uni, 'generateEmbedding').mockResolvedValue({
        embedding: emb,
        provider
      });

      const { createRelationGraph } = await import(
        '../../../infrastructure/relation-graph-factory.js'
      );
      const realGraph = createRelationGraph(db);
      const failingGraph: IRelationGraph = {
        ...realGraph,
        addRelation: vi.fn(async () => {
          throw new Error('boom');
        })
      };

      const summarization = new SummarizationService();
      vi.spyOn(summarization, 'summarizeCluster').mockResolvedValue(llmSummary('ok'));
      const svc = new SleepConsolidationService(db, {
        memoryEmbeddingService: memEmb,
        relationGraph: failingGraph,
        summarizationService: summarization
      });

      const result = await svc.run({ ownerIdFilter: 'agent-x' });

      expect(result.errors.some(e => e.error.includes('boom'))).toBe(true);
      expect(result.semanticsCreated).toBe(0);
      const unmarked = DatabaseUtils.get(
        db,
        `SELECT COUNT(*) AS c FROM memory_item WHERE type = 'episodic' AND COALESCE(is_consolidated,0) = 0`
      ) as { c: number };
      expect(Number(unmarked.c)).toBe(10);
    });
  });

  describe('#1549: defer insufficient consolidation', () => {
    const emb = [1, 0, 0, 0];

    it('without LLM keys does not mark episodics consolidated (regression fixture)', async () => {
      delete process.env.OPENAI_API_KEY;
      delete process.env.GEMINI_API_KEY;
      insertEpisodic(db, 'e0', { owner: 'agent-x', importance: 0.9, content: 'alpha body' });
      insertEpisodic(db, 'e1', { owner: 'agent-x', importance: 0.4, content: 'beta body' });
      insertEmbedding(db, 'e0', emb);
      insertEmbedding(db, 'e1', emb);

      const { createRelationGraph } = await import(
        '../../../infrastructure/relation-graph-factory.js'
      );
      const svc = new SleepConsolidationService(db, {
        relationGraph: createRelationGraph(db)
      });
      const result = await svc.run({ ownerIdFilter: 'agent-x' });
      expect(result.semanticsCreated).toBe(0);
      expect(result.episodicsConsolidated).toBe(0);
      expect(result.errors.some(e => e.error === 'deferred:no_llm_configured')).toBe(true);
      expect(episodicImportance(db, 'e0')).toBe(0.9);
      expect(episodicImportance(db, 'e1')).toBe(0.4);
    });

    it('429 stops remaining clusters and leaves all episodics for a later run', async () => {
      delete process.env.OPENAI_API_KEY;
      delete process.env.GEMINI_API_KEY;
      const embA = [1, 0, 0, 0];
      const embB = [0, 1, 0, 0];
      for (let i = 0; i < 5; i++) {
        insertEpisodic(db, `a${i}`, { owner: 'agent-x' });
        insertEmbedding(db, `a${i}`, embA);
      }
      for (let i = 0; i < 5; i++) {
        insertEpisodic(db, `b${i}`, { owner: 'agent-x' });
        insertEmbedding(db, `b${i}`, embB);
      }

      const summarization = new SummarizationService();
      let clusterCalls = 0;
      vi.spyOn(summarization, 'summarizeCluster').mockImplementation(async () => {
        clusterCalls++;
        if (clusterCalls === 1) {
          return { ok: false, reason: 'quota_exceeded' };
        }
        return llmSummary('should not run');
      });

      const { createRelationGraph } = await import(
        '../../../infrastructure/relation-graph-factory.js'
      );
      const svc = new SleepConsolidationService(db, {
        summarizationService: summarization,
        relationGraph: createRelationGraph(db)
      });
      const result = await svc.run({ ownerIdFilter: 'agent-x' });
      expect(result.stoppedDueToQuota).toBe(true);
      expect(result.semanticsCreated).toBe(0);
      expect(clusterCalls).toBe(1);
      expect(result.errors.some(e => e.error === 'deferred:run_stopped_after_quota')).toBe(true);

      const pending = DatabaseUtils.get(
        db,
        `SELECT COUNT(*) AS c FROM memory_item WHERE type = 'episodic' AND COALESCE(is_consolidated,0) = 0`
      ) as { c: number };
      expect(Number(pending.c)).toBe(10);

      clusterCalls = 0;
      vi.spyOn(summarization, 'summarizeCluster').mockResolvedValue(llmSummary('recovered'));
      const retry = await svc.run({ ownerIdFilter: 'agent-x' });
      expect(retry.semanticsCreated).toBeGreaterThanOrEqual(1);
      expect(retry.episodicsConsolidated).toBeGreaterThan(0);
    });

    it('LLM success path unchanged', async () => {
      vi.stubEnv('GEMINI_API_KEY', 'g-test');
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: '  real summary  ' }] } }]
        })
      }) as typeof fetch;

      for (let i = 0; i < 10; i++) {
        const id = `e${i}`;
        insertEpisodic(db, id, { owner: 'agent-x' });
        insertEmbedding(db, id, emb);
      }

      const { createRelationGraph } = await import(
        '../../../infrastructure/relation-graph-factory.js'
      );
      const svc = new SleepConsolidationService(db, {
        relationGraph: createRelationGraph(db)
      });
      const result = await svc.run({ ownerIdFilter: 'agent-x' });
      expect(result.semanticsCreated).toBe(1);
      expect(result.episodicsConsolidated).toBe(10);
      expect(result.stoppedDueToQuota).toBeFalsy();
    });
  });

  describe('#1627: CONSOLIDATION_MODE=link', () => {
    const emb = [1, 0, 0, 0];

    function linkServiceWithSpies() {
      const summarization = new SummarizationService();
      const summarizeCluster = vi
        .spyOn(summarization, 'summarizeCluster')
        .mockRejectedValue(new Error('LLM must not run in link mode'));
      const summarizeMerge = vi.spyOn(summarization, 'summarizeMergeForConsolidation');
      const findMergeTarget = vi.spyOn(
        SleepConsolidationService.prototype as unknown as {
          findMergeTarget: (...args: unknown[]) => Promise<unknown>;
        },
        'findMergeTarget'
      );
      const createAndStoreEmbedding = vi.spyOn(
        MemoryEmbeddingService.prototype,
        'createAndStoreEmbedding'
      );
      return {
        summarization,
        summarizeCluster,
        summarizeMerge,
        findMergeTarget,
        createAndStoreEmbedding,
        async run(owner = 'agent-x') {
          const { createRelationGraph } = await import(
            '../../../infrastructure/relation-graph-factory.js'
          );
          const svc = new SleepConsolidationService(db, {
            summarizationService: summarization,
            relationGraph: createRelationGraph(db)
          });
          return svc.run({ ownerIdFilter: owner });
        }
      };
    }

    it.each(['link', undefined])('links cluster with REFERENCES, preserves importance and memory count, no LLM (mode=%s)', async mode => {
      vi.stubEnv('CONSOLIDATION_MODE', mode);
      insertEpisodic(db, 'e_high', { owner: 'agent-x', importance: 0.9, content: 'alpha' });
      insertEpisodic(db, 'e_low', { owner: 'agent-x', importance: 0.4, content: 'beta' });
      insertEmbedding(db, 'e_high', emb);
      insertEmbedding(db, 'e_low', emb);

      const beforeCount = DatabaseUtils.get(
        db,
        `SELECT COUNT(*) AS c FROM memory_item`
      ) as { c: number };

      const spies = linkServiceWithSpies();
      const result = await spies.run();

      expect(spies.summarizeCluster).not.toHaveBeenCalled();
      expect(spies.summarizeMerge).not.toHaveBeenCalled();
      expect(spies.findMergeTarget).not.toHaveBeenCalled();
      expect(spies.createAndStoreEmbedding).not.toHaveBeenCalled();
      expect(result.consolidationMode).toBe('link');
      expect(result.semanticsCreated).toBe(0);
      expect(result.semanticsMerged).toBe(0);
      expect(result.clustersProcessed).toBe(1);
      expect(result.episodicsConsolidated).toBe(2);

      const afterCount = DatabaseUtils.get(
        db,
        `SELECT COUNT(*) AS c FROM memory_item`
      ) as { c: number };
      expect(afterCount.c).toBe(beforeCount.c);

      expect(episodicImportance(db, 'e_high')).toBe(0.9);
      expect(episodicImportance(db, 'e_low')).toBe(0.4);

      const rel = DatabaseUtils.all(
        db,
        `SELECT source_id, target_id, relation_type FROM memory_relation WHERE relation_type = 'REFERENCES'`
      ) as Array<{ source_id: string; target_id: string; relation_type: string }>;
      expect(rel).toEqual([{ source_id: 'e_low', target_id: 'e_high', relation_type: 'REFERENCES' }]);

      const second = await spies.run();
      expect(second.clustersFound).toBe(0);
      expect(second.clustersProcessed).toBe(0);
      expect(second.semanticsCreated).toBe(0);
    });

    it('links three-member cluster to the seed the members were compared with, not the most important one', async () => {
      vi.stubEnv('CONSOLIDATION_MODE', 'link');
      insertEpisodic(db, 'e_a', { owner: 'agent-x', importance: 0.3, content: 'a' });
      insertEpisodic(db, 'e_b', { owner: 'agent-x', importance: 0.9, content: 'b' });
      insertEpisodic(db, 'e_c', { owner: 'agent-x', importance: 0.5, content: 'c' });
      for (const id of ['e_a', 'e_b', 'e_c']) {
        insertEmbedding(db, id, emb);
      }

      const spies = linkServiceWithSpies();
      const result = await spies.run();
      expect(result.clustersProcessed).toBe(1);
      expect(result.episodicsConsolidated).toBe(3);

      const rel = DatabaseUtils.all(
        db,
        `SELECT source_id, target_id FROM memory_relation WHERE relation_type = 'REFERENCES' ORDER BY source_id`
      ) as Array<{ source_id: string; target_id: string }>;
      expect(rel).toEqual([
        { source_id: 'e_b', target_id: 'e_a' },
        { source_id: 'e_c', target_id: 'e_a' }
      ]);
    });

    it('picks the first member by id as the seed the others link to', async () => {
      vi.stubEnv('CONSOLIDATION_MODE', 'link');
      insertEpisodic(db, 'e_tie_a', { owner: 'agent-x', importance: 0.6, content: 'a' });
      insertEpisodic(db, 'e_tie_b', { owner: 'agent-x', importance: 0.6, content: 'b' });
      insertEmbedding(db, 'e_tie_a', emb);
      insertEmbedding(db, 'e_tie_b', emb);

      const spies = linkServiceWithSpies();
      await spies.run();

      const rel = DatabaseUtils.all(
        db,
        `SELECT source_id, target_id FROM memory_relation WHERE relation_type = 'REFERENCES'`
      ) as Array<{ source_id: string; target_id: string }>;
      expect(rel).toEqual([{ source_id: 'e_tie_b', target_id: 'e_tie_a' }]);
    });

    it('does not duplicate REFERENCES when link run twice on the same cluster', async () => {
      vi.stubEnv('CONSOLIDATION_MODE', 'link');
      insertEpisodic(db, 'e_dup_a', { owner: 'agent-x', importance: 0.8, content: 'a' });
      insertEpisodic(db, 'e_dup_b', { owner: 'agent-x', importance: 0.2, content: 'b' });
      insertEmbedding(db, 'e_dup_a', emb);
      insertEmbedding(db, 'e_dup_b', emb);

      const spies = linkServiceWithSpies();
      await spies.run();
      DatabaseUtils.run(
        db,
        `UPDATE memory_item SET is_consolidated = 0 WHERE id IN ('e_dup_a', 'e_dup_b')`
      );
      await spies.run();

      const relCount = DatabaseUtils.get(
        db,
        `SELECT COUNT(*) AS c FROM memory_relation WHERE relation_type = 'REFERENCES'`
      ) as { c: number };
      expect(relCount.c).toBe(1);
    });
  });
});
