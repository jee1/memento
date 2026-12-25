import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mementoConfig } from '../../../shared/config/index.js';
import {
  createProviderVectorSearchTask,
  type ProviderVectorSearchDeps,
} from '../../search/algorithms/hybrid-search-provider-parallel.js';
import { EmbeddingProviderFactory } from '../providers/embedding-provider-factory.js';
import { warmUpLocalEmbeddingModel } from './local-model-warm-up.js';
import { UnifiedEmbeddingService } from './unified-embedding-service.js';

const { pipeline } = vi.hoisted(() => ({ pipeline: vi.fn() }));
vi.mock('@huggingface/transformers', () => ({ pipeline, env: {} }));

// 벡터 검색 제한 2000ms 보다 오래 걸려야 한다.
const LOAD_MS = 2500;
const fakeModel = async (): Promise<{ data: Float32Array }> => ({ data: new Float32Array(384).fill(0.1) });

const deps: ProviderVectorSearchDeps = {
  generateQueryVector: async (query, _searchId, preferred) => {
    const result = await new UnifiedEmbeddingService().embedQuery(query, preferred);
    return { embedding: result!.embedding, actualProvider: result!.provider! };
  },
  vectorSearch: async () => [{
    memory_id: 'm1',
    content: 'c',
    type: 'semantic',
    importance: 0.5,
    created_at: '2026-01-01T00:00:00Z',
    pinned: false,
    similarity: 0.9,
  }],
  logSearchStep: () => {},
};

describe('warmUpLocalEmbeddingModel', () => {
  const originalConfig = { ...mementoConfig };
  const factory = EmbeddingProviderFactory.getInstance();

  beforeEach(() => {
    pipeline.mockReset();
    pipeline.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(fakeModel), LOAD_MS)));
    mementoConfig.embeddingProvider = 'minilm';
    factory.reset();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    Object.assign(mementoConfig, originalConfig);
  });

  it('gives the first vector search results although loading takes longer than the search limit', async () => {
    const warmUp = warmUpLocalEmbeddingModel();
    await vi.advanceTimersByTimeAsync(LOAD_MS);
    await warmUp;

    const search = createProviderVectorSearchTask(deps, 'minilm', 'first recall', { limit: 5, threshold: 0 }, 's1');
    await vi.advanceTimersByTimeAsync(LOAD_MS);
    const outcome = await search;

    expect(outcome.error).toBeNull();
    expect(outcome.results).toHaveLength(1);
  });

  it.each(['openai', 'gemini', 'tfidf'] as const)('loads only the local model when configured for %s', async (provider) => {
    Object.assign(mementoConfig, { embeddingProvider: provider, openaiApiKey: 'test-key', geminiApiKey: 'test-key' });
    factory.reset();
    const openai = vi.spyOn(factory.getProvider('openai')!, 'generateEmbedding');
    const gemini = vi.spyOn(factory.getProvider('gemini')!, 'generateEmbedding');

    const warmUp = warmUpLocalEmbeddingModel();
    await vi.advanceTimersByTimeAsync(LOAD_MS);
    await warmUp;

    expect(pipeline).toHaveBeenCalledOnce();
    expect(openai).not.toHaveBeenCalled();
    expect(gemini).not.toHaveBeenCalled();
  });

  it('rejects when loading fails and loads again on the next call', async () => {
    pipeline.mockRejectedValueOnce(new Error('disk not ready'));

    await expect(warmUpLocalEmbeddingModel()).rejects.toThrow('disk not ready');
    const retry = warmUpLocalEmbeddingModel();
    await vi.advanceTimersByTimeAsync(LOAD_MS);

    await expect(retry).resolves.toBeUndefined();
    expect(pipeline).toHaveBeenCalledTimes(2);
  });
});
