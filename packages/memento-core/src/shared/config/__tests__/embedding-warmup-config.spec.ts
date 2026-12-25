import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('MEMENTO_EMBEDDING_WARMUP_ENABLED config load', () => {
  it('defaults to true when unset', async () => {
    vi.resetModules();
    vi.stubEnv('MEMENTO_EMBEDDING_WARMUP_ENABLED', undefined);
    const { mementoConfig } = await import('../index.js');

    expect(mementoConfig.embeddingWarmUpEnabled).toBe(true);
  });

  it('is false when set to false', async () => {
    vi.resetModules();
    vi.stubEnv('MEMENTO_EMBEDDING_WARMUP_ENABLED', 'false');
    const { mementoConfig } = await import('../index.js');

    expect(mementoConfig.embeddingWarmUpEnabled).toBe(false);
  });

  it('is true when set to true', async () => {
    vi.resetModules();
    vi.stubEnv('MEMENTO_EMBEDDING_WARMUP_ENABLED', 'true');
    const { mementoConfig } = await import('../index.js');

    expect(mementoConfig.embeddingWarmUpEnabled).toBe(true);
  });
});
