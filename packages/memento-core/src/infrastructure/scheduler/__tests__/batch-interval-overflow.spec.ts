import { afterEach, describe, expect, it, vi } from 'vitest';
import { scheduleBatchJob } from '../batch-scheduler/batch-scheduler-interval.js';
import { mergeBatchSchedulerJobConfig } from '../batch-scheduler/batch-scheduler-default-config.js';
import { updateBatchSchedulerConfig } from '../batch-scheduler/batch-scheduler-status.js';
import { capTimerMs } from '../../../shared/utils/timer-delay.js';

// fake timer 는 상한 초과를 1ms 로 바꾸지 않아 실제 타이머로 잰다 (#2005)
const TOO_LONG = 2_147_483_648;

async function countQueued(interval: number, firstRunDelayMs?: number): Promise<number> {
  const addJobToQueue = vi.fn();
  const intervals = new Map<string, ReturnType<typeof setInterval>>();
  const deps = { jobExecutionCoordinator: { addJobToQueue }, intervals } as unknown as Parameters<typeof scheduleBatchJob>[0];
  scheduleBatchJob(deps, 'cleanup', interval, async () => {}, 1, { firstRunDelayMs });
  await new Promise(resolve => setTimeout(resolve, 50));
  intervals.forEach(clearTimeout);
  return addJobToQueue.mock.calls.length;
}

describe('타이머 상한을 넘는 주기 (#2005)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('env 로 24.8일을 넘긴 주기는 등록 때 한 번만 큐에 넣고 경고한다', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('FORGETTING_CLEANUP_INTERVAL_MS', String(TOO_LONG));
    const { cleanupInterval } = mergeBatchSchedulerJobConfig();

    expect(await countQueued(cleanupInterval)).toBe(1);
    expect(warn.mock.calls.flat().join('\n')).toContain('cleanupInterval');
  });

  it('첫 실행 지연이 주기에서 나와도 상한을 넘지 않는다', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { cleanupInterval } = mergeBatchSchedulerJobConfig({ cleanupInterval: TOO_LONG });

    expect(await countQueued(cleanupInterval, cleanupInterval)).toBe(0);
  });

  it('capTimerMs 는 +Infinity 도 상한으로 맞춘다', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(capTimerMs(Infinity, 'X')).toBe(2_147_483_647);
  });

  it('Infinity 주기는 거부한다', () => {
    expect(() => updateBatchSchedulerConfig(mergeBatchSchedulerJobConfig(), { cleanupInterval: Infinity }, () => {}))
      .toThrow('cleanupInterval must be a positive finite number');
  });

  it('updateConfig 로 넣은 값도 상한으로 맞춘다', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const updated = updateBatchSchedulerConfig(
      mergeBatchSchedulerJobConfig(),
      { sleepConsolidationInterval: TOO_LONG },
      () => {}
    );

    expect(updated.sleepConsolidationInterval).toBe(2_147_483_647);
  });
});
