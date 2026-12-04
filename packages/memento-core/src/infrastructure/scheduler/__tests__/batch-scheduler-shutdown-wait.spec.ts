import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SHUTDOWN_JOB_WAIT_MS,
  waitForRunningBatchJobs,
} from '../batch-scheduler/batch-scheduler-interval.js';

describe('waitForRunningBatchJobs 정지 대기 상한 (#1941)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function makeDeps(running: string[]) {
    const log = vi.fn();
    const deps = {
      jobExecutionCoordinator: {},
      intervals: new Map(),
      jobQueue: { get runningCount() { return running.length; }, getRunningNames: () => [...running] },
      log,
    };
    return { deps: deps as unknown as Parameters<typeof waitForRunningBatchJobs>[0], log };
  }

  it('끝나지 않는 잡이 있어도 상한 안에 돌아오고 남은 잡 이름을 남긴다', async () => {
    const { deps, log } = makeDeps(['a', 'b']);
    let done = false;
    const waiting = waitForRunningBatchJobs(deps).then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(SHUTDOWN_JOB_WAIT_MS + 200);
    await waiting;
    expect(done).toBe(true);
    expect(SHUTDOWN_JOB_WAIT_MS).toBeLessThan(10_000);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('2 jobs still running'), expect.objectContaining({ runningJobs: ['a', 'b'] }));
  });

  it('잡이 상한 전에 끝나면 경고 없이 돌아온다', async () => {
    const running = ['a'];
    const { deps, log } = makeDeps(running);
    let done = false;
    const waiting = waitForRunningBatchJobs(deps).then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(300);
    expect(done).toBe(false);
    running.length = 0;
    await vi.advanceTimersByTimeAsync(200);
    expect(done).toBe(true);
    await waiting;
    expect(log).not.toHaveBeenCalled();
  });
});
