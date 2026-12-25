import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { createMementoCore, initAttachmentsAtBoot, logger, mementoConfig, warmUpLocalEmbeddingModel } from '@memento/core';
import { cleanupTestDatabase, setupTestDatabase, type TestDatabaseContext } from './test/helpers/test-database.js';
import { writeServerInfo } from './server-info.js';

vi.mock('@memento/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@memento/core')>();
  return {
    ...actual,
    createMementoCore: vi.fn(actual.createMementoCore),
    initAttachmentsAtBoot: vi.fn(actual.initAttachmentsAtBoot),
    warmUpLocalEmbeddingModel: vi.fn().mockResolvedValue(undefined),
  };
});
vi.mock('./server-info.js', () => ({
  resolveServerInfoConfigDir: () => '/test-config',
  writeServerInfo: vi.fn().mockResolvedValue(undefined),
  deleteServerInfo: vi.fn().mockResolvedValue(undefined),
}));

const SIDECAR_TOKEN = 'sidecar-test-token-01234567890123456';

describe('HTTP sidecar lifecycle', () => {
  let ctx: TestDatabaseContext;
  let http: typeof import('./http-server.js');
  const originalConfig = { ...mementoConfig };

  beforeAll(async () => { ctx = await setupTestDatabase(); });
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.mocked(writeServerInfo).mockResolvedValue(undefined);
    Object.assign(mementoConfig, {
      port: 0,
      httpListenHost: '127.0.0.1',
      apiTokens: [{ id: 'test', secret: SIDECAR_TOKEN, scopes: ['tools:invoke'] }],
    });
    http = await import('./http-server.js');
  });
  afterEach(async () => {
    await http.closeHttpServer();
    Object.assign(mementoConfig, originalConfig);
    vi.restoreAllMocks();
  });
  afterAll(async () => { await cleanupTestDatabase(ctx); });

  it('reuses the core, awaits discovery publication, and leaves process handlers to stdio', async () => {
    const handlerCounts = ['SIGINT', 'SIGTERM', 'uncaughtException'].map((event) => process.listenerCount(event));
    let releaseWrite!: () => void;
    vi.mocked(writeServerInfo).mockImplementationOnce(() => new Promise<void>((resolve) => { releaseWrite = resolve; }));
    let started = false;
    const startup = http.startServer({ database: ctx.db, serverServices: ctx.services }).then((server) => {
      started = true;
      return server;
    });
    await vi.waitFor(() => expect(writeServerInfo).toHaveBeenCalledOnce());
    expect(started).toBe(false);
    releaseWrite();
    const server = await startup;
    const port = (server.address() as AddressInfo).port;
    expect(port).toBeGreaterThan(0);
    expect(writeServerInfo).toHaveBeenCalledWith('/test-config', port);
    expect(createMementoCore).not.toHaveBeenCalled();
    expect(http.__test.getDatabase()).toBe(ctx.db);
    expect(http.__test.getSearchEngine()).toBe(ctx.services.searchEngine);
    expect(['SIGINT', 'SIGTERM', 'uncaughtException'].map((event) => process.listenerCount(event))).toEqual(handlerCounts);
    expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);
  });

  it('rejects an occupied port without stopping the shared services or database', async () => {
    const occupied = createServer();
    await new Promise<void>((resolve) => occupied.listen(0, '127.0.0.1', resolve));
    mementoConfig.port = (occupied.address() as AddressInfo).port;
    const stop = vi.spyOn(ctx.services.batchScheduler!, 'stop');
    const logError = vi.spyOn(logger, 'error');
    try {
      await expect(http.startServer({ database: ctx.db, serverServices: ctx.services })).rejects.toMatchObject({ code: 'EADDRINUSE' });
      expect(ctx.db.open).toBe(true);
      expect(stop).not.toHaveBeenCalled();
      expect(writeServerInfo).not.toHaveBeenCalled();
      expect(logError).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve) => occupied.close(() => resolve()));
    }
  });

  it('removes startup listeners after a synchronous listen failure', async () => {
    const server = http.__test.getServer();
    const originalListening = server.listeners('listening');
    const originalErrors = server.listeners('error');
    vi.spyOn(server, 'listen').mockImplementation(() => { throw new RangeError('invalid port'); });
    await expect(http.startServer({ database: ctx.db, serverServices: ctx.services })).rejects.toThrow('invalid port');
    expect(server.listeners('listening').every((listener) => originalListening.includes(listener))).toBe(true);
    expect(server.listeners('error').every((listener) => originalErrors.includes(listener))).toBe(true);
    expect(ctx.db.open).toBe(true);
  });

  it('keeps serving when publishing server info fails', async () => {
    vi.mocked(writeServerInfo).mockRejectedValueOnce(new Error('read-only config directory'));
    const server = await http.startServer({ database: ctx.db, serverServices: ctx.services });
    expect(server.listening).toBe(true);
    expect(ctx.db.open).toBe(true);
  });

  it('creates its own core and registers cleanup handlers in standalone mode', async () => {
    const lifecycle = await import('./http-server-lifecycle.js');
    const register = vi.spyOn(lifecycle, 'registerCleanupHandlers').mockImplementation(() => {});
    vi.mocked(createMementoCore).mockResolvedValueOnce({ db: ctx.db, services: ctx.services } as Awaited<ReturnType<typeof createMementoCore>>);
    const server = await http.startServer();
    expect(server.listening).toBe(true);
    expect(createMementoCore).toHaveBeenCalledOnce();
    expect(register).toHaveBeenCalledOnce();
  });

  it('leaves the inbox check to stdio as a sidecar and does it itself in standalone mode', async () => {
    await http.startServer({ database: ctx.db, serverServices: ctx.services });
    expect(initAttachmentsAtBoot).not.toHaveBeenCalled();
    await http.closeHttpServer();
    vi.resetModules();
    http = await import('./http-server.js');
    const lifecycle = await import('./http-server-lifecycle.js');
    vi.spyOn(lifecycle, 'registerCleanupHandlers').mockImplementation(() => {});
    vi.mocked(createMementoCore).mockResolvedValueOnce({ db: ctx.db, services: ctx.services } as Awaited<ReturnType<typeof createMementoCore>>);
    await http.startServer();
    expect(initAttachmentsAtBoot).toHaveBeenCalledOnce();
  });

  async function mockStandaloneCore() {
    const lifecycle = await import('./http-server-lifecycle.js');
    const register = vi.spyOn(lifecycle, 'registerCleanupHandlers').mockImplementation(() => {});
    vi.mocked(createMementoCore).mockResolvedValueOnce({ db: ctx.db, services: ctx.services } as Awaited<ReturnType<typeof createMementoCore>>);
    return register;
  }

  it('does not listen until the embedding model is loaded', async () => {
    const register = await mockStandaloneCore();
    let release!: () => void;
    vi.mocked(warmUpLocalEmbeddingModel).mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    const listen = vi.spyOn(http.__test.getServer(), 'listen');
    const startup = http.startServer();
    await vi.waitFor(() => expect(register).toHaveBeenCalled());
    expect(listen).not.toHaveBeenCalled();
    expect(http.__test.getServer().listening).toBe(false);
    release();
    expect((await startup).listening).toBe(true);
  });

  it('loads nothing before listening when warm-up is turned off', async () => {
    await mockStandaloneCore();
    mementoConfig.embeddingWarmUpEnabled = false;
    const server = await http.startServer();
    expect(server.listening).toBe(true);
    expect(warmUpLocalEmbeddingModel).not.toHaveBeenCalled();
  });

  it('does not listen or publish server.json when SIGTERM arrives while the model is loading', async () => {
    // mockStandaloneCore 는 registerCleanupHandlers 를 가짜로 바꾼다. 실제 핸들러가 필요하므로 쓰지 않는다.
    vi.mocked(createMementoCore).mockResolvedValueOnce({ db: ctx.db, services: ctx.services } as Awaited<ReturnType<typeof createMementoCore>>);
    const lifecycle = await import('./http-server-lifecycle.js');
    // 공유 ctx 의 서비스와 DB 를 닫지 않도록 performCleanup 을 가짜로 바꾼다.
    vi.spyOn(lifecycle, 'performCleanup').mockResolvedValue(undefined);
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const events = ['SIGINT', 'SIGTERM', 'uncaughtException'] as const;
    const originalListeners = events.map((event) => process.listeners(event));
    let release!: () => void;
    vi.mocked(warmUpLocalEmbeddingModel).mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    const listen = vi.spyOn(http.__test.getServer(), 'listen');
    try {
      const startup = http.startServer();
      let sigtermHandler: (() => Promise<void>) | undefined;
      await vi.waitFor(() => {
        const added = process.listeners('SIGTERM').filter((listener) => !originalListeners[1].includes(listener));
        expect(added).toHaveLength(1);
        sigtermHandler = added[0] as unknown as () => Promise<void>;
      });
      const handlerPromise = sigtermHandler!();
      release();
      await startup;
      await handlerPromise;
      expect(listen).not.toHaveBeenCalled();
      expect(http.__test.getServer().listening).toBe(false);
      expect(writeServerInfo).not.toHaveBeenCalled();
    } finally {
      events.forEach((event, index) => {
        for (const listener of process.listeners(event)) {
          if (!originalListeners[index].includes(listener)) {
            process.removeListener(event, listener);
          }
        }
      });
    }
  });

  it('listens with a warning when loading the embedding model fails', async () => {
    await mockStandaloneCore();
    const { logger: serverLogger } = await import('@memento/core');
    const warn = vi.spyOn(serverLogger, 'warn');
    vi.mocked(warmUpLocalEmbeddingModel).mockRejectedValueOnce(new Error('no model'));
    expect((await http.startServer()).listening).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('미리 올리지 못했습니다'), { error: 'no model' });
  });

  it('listens after the wait limit while the embedding model is still loading', async () => {
    await mockStandaloneCore();
    vi.mocked(warmUpLocalEmbeddingModel).mockImplementationOnce(() => new Promise<void>(() => {}));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let server: Awaited<ReturnType<typeof http.startServer>> | undefined;
      const startup = http.startServer().then((started) => { server = started; });
      await vi.advanceTimersByTimeAsync(9_999);
      expect(server).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await startup;
      expect(server!.listening).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves the embedding model to the first call when it runs as a sidecar', async () => {
    await http.startServer({ database: ctx.db, serverServices: ctx.services });
    expect(warmUpLocalEmbeddingModel).not.toHaveBeenCalled();
  });

  it('closes active WebSocket and SSE connections while preserving the core', async () => {
    const server = await http.startServer({ database: ctx.db, serverServices: ctx.services });
    const port = (server.address() as AddressInfo).port;
    const socket = new WebSocket(`ws://127.0.0.1:${port}`, {
      headers: { Authorization: `Bearer ${SIDECAR_TOKEN}` },
    });
    await once(socket, 'open');
    const socketClosed = once(socket, 'close');
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      headers: { Authorization: `Bearer ${SIDECAR_TOKEN}` },
    });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    await reader.read();
    await http.closeHttpServer();
    await socketClosed;
    while (!(await reader.read()).done) { /* drain buffered SSE frames */ }
    expect(server.listening).toBe(false);
    expect(ctx.db.open).toBe(true);
  });
});
