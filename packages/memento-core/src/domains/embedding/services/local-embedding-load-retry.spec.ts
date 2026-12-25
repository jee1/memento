import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalEmbeddingService } from './local-embedding-service.js';

const { pipeline } = vi.hoisted(() => ({ pipeline: vi.fn() }));
vi.mock('@huggingface/transformers', () => ({ pipeline, env: {} }));

const fakeModel = async (): Promise<{ data: Float32Array }> => ({ data: new Float32Array(384).fill(0.1) });

describe('LocalEmbeddingService model loading', () => {
  beforeEach(() => {
    pipeline.mockReset();
    pipeline.mockResolvedValue(fakeModel);
  });

  it('loads again on the next call after a failed load', async () => {
    pipeline.mockRejectedValueOnce(new Error('disk not ready'));
    const service = new LocalEmbeddingService();

    await expect(service.embedQuery('첫 질의')).rejects.toThrow('disk not ready');
    await expect(service.embedQuery('첫 질의')).resolves.toMatchObject({ model: expect.any(String) });
    expect(pipeline).toHaveBeenCalledTimes(2);
  });

  it('shares one load between concurrent calls', async () => {
    const service = new LocalEmbeddingService();

    await Promise.all([service.embedQuery('하나'), service.embedQuery('둘')]);

    expect(pipeline).toHaveBeenCalledTimes(1);
  });
});
