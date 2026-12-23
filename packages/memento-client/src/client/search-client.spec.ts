import { describe, it, expect, vi } from 'vitest';
import { recall, hybridSearch } from './search-client.js';
import type { MementoClientCore } from './client-context.js';

const buildClient = (): MementoClientCore =>
  ({
    ensureConnected: vi.fn(),
    httpClient: {
      post: vi.fn().mockResolvedValue({
        data: { result: { items: [], total_count: 0, query_time: 0 } },
      }),
    },
  }) as unknown as MementoClientCore;

describe('search-client recall caller header', () => {
  it('direct recall posts with two arguments and no caller header', async () => {
    const client = buildClient();

    await recall(client, 'q');

    const post = client.httpClient.post as ReturnType<typeof vi.fn>;
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0]).toHaveLength(2);
    expect(post.mock.calls[0][0]).toBe('/tools/recall');
  });

  it('automatic recall sends the caller header and omits automatic from the body', async () => {
    const client = buildClient();

    await recall(client, 'q', undefined, undefined, { automatic: true });

    const post = client.httpClient.post as ReturnType<typeof vi.fn>;
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][0]).toBe('/tools/recall');
    expect(post.mock.calls[0][2]).toEqual({ headers: { 'X-Memento-Caller': 'hook' } });
    expect(post.mock.calls[0][1]).not.toHaveProperty('automatic');
  });

  it('hybridSearch with automatic sends the caller header', async () => {
    const client = buildClient();

    await hybridSearch(client, { query: 'q', automatic: true });

    const post = client.httpClient.post as ReturnType<typeof vi.fn>;
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][0]).toBe('/tools/recall');
    expect(post.mock.calls[0][2]).toEqual({ headers: { 'X-Memento-Caller': 'hook' } });
    expect(post.mock.calls[0][1]).not.toHaveProperty('automatic');
  });
});