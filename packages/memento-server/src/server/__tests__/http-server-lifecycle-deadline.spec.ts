import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const closeDatabase = vi.fn();
let shutdownImpl: () => Promise<void> = async () => {};

vi.mock('@memento/core', () => ({
  closeDatabase: (db: unknown) => closeDatabase(db),
  shutdownServices: () => shutdownImpl(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../server-info.js', () => ({
  deleteServerInfo: vi.fn(async () => {}),
  resolveServerInfoConfigDir: () => '/nonexistent',
}));

describe('performCleanup 서비스 정지 상한 (#1941)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    closeDatabase.mockClear();
    vi.resetModules();
  });
  afterEach(() => vi.useRealTimers());

  it('서비스 정지가 끝나지 않아도 상한 뒤에 DB 를 닫는다', async () => {
    shutdownImpl = () => new Promise<void>(() => {});
    const { performCleanup, SERVICES_SHUTDOWN_DEADLINE_MS } = await import('../http-server-lifecycle.js');
    const db = { name: 'fake' } as never;
    const setDb = vi.fn();
    const cleanup = performCleanup({
      getDb: () => db,
      setDb,
      getServerServices: () => ({}) as never,
      setServerServices: vi.fn(),
      writeDiagnostics: async () => {},
    });
    await vi.advanceTimersByTimeAsync(SERVICES_SHUTDOWN_DEADLINE_MS - 1);
    expect(closeDatabase).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    await cleanup;
    expect(closeDatabase).toHaveBeenCalledWith(db);
    expect(setDb).toHaveBeenCalledWith(null);
    expect(SERVICES_SHUTDOWN_DEADLINE_MS).toBeLessThan(30_000);
  });

  it('서비스 정지가 빨리 끝나면 기다리지 않고 DB 를 닫는다', async () => {
    shutdownImpl = async () => {};
    const { performCleanup } = await import('../http-server-lifecycle.js');
    await performCleanup({
      getDb: () => ({}) as never,
      setDb: vi.fn(),
      getServerServices: () => ({}) as never,
      setServerServices: vi.fn(),
      writeDiagnostics: async () => {},
    });
    expect(closeDatabase).toHaveBeenCalledTimes(1);
  });

  it('상한에 걸려도 DB 를 닫기 전에 체크포인트 스케줄러의 전용 연결을 닫는다', async () => {
    shutdownImpl = () => new Promise<void>(() => {});
    const { performCleanup, SERVICES_SHUTDOWN_DEADLINE_MS } = await import('../http-server-lifecycle.js');
    const closeDedicatedConnection = vi.fn();
    const cleanup = performCleanup({
      getDb: () => ({}) as never,
      setDb: vi.fn(),
      getServerServices: () => ({ walCheckpointScheduler: { closeDedicatedConnection } }) as never,
      setServerServices: vi.fn(),
      writeDiagnostics: async () => {},
    });
    await vi.advanceTimersByTimeAsync(SERVICES_SHUTDOWN_DEADLINE_MS + 1);
    await cleanup;
    expect(closeDedicatedConnection).toHaveBeenCalledTimes(1);
    expect(closeDedicatedConnection.mock.invocationCallOrder[0]).toBeLessThan(closeDatabase.mock.invocationCallOrder[0]!);
  });

  it('전용 연결 닫기가 던져도 DB 는 닫는다', async () => {
    shutdownImpl = async () => {};
    const { performCleanup } = await import('../http-server-lifecycle.js');
    await performCleanup({
      getDb: () => ({}) as never,
      setDb: vi.fn(),
      getServerServices: () =>
        ({ walCheckpointScheduler: { closeDedicatedConnection: () => { throw new Error('boom'); } } }) as never,
      setServerServices: vi.fn(),
      writeDiagnostics: async () => {},
    });
    expect(closeDatabase).toHaveBeenCalledTimes(1);
  });
});
