import { afterEach, describe, expect, it, vi } from 'vitest';
import { scheduleBatchJob } from '../batch-scheduler/batch-scheduler-interval.js';
import type { BatchJobConfig, BatchJobResult } from '../batch-scheduler/batch-scheduler-types.js';
import type { BatchRecurringScheduleContext } from '../batch-scheduler/batch-recurring-schedules.js';
import {
  registerAllRecurringJobs,
  scheduleCleanupJob,
  scheduleEmbeddingReconciliation,
  scheduleSleepConsolidation,
  scheduleSupersedeCandidateScan,
} from '../batch-scheduler/batch-recurring-schedules.js';

function createFakeContext(
  overrides: Partial<BatchRecurringScheduleContext> = {}
): { ctx: BatchRecurringScheduleContext; cleanupJob: () => Promise<unknown> } {
  let cleanupJob!: () => Promise<unknown>;
  const config: BatchJobConfig = {
    cleanupInterval: 60_000,
    walCheckpointInterval: 60_000,
    lockMonitorInterval: 60_000,
    reflexionCleanupInterval: 60_000,
    reflexionHealthCheckInterval: 30_000,
    monitoringInterval: 10_000,
    healthCheckInterval: 10_000,
    logRotationInterval: 86_400_000,
    qualityMeasurementInterval: 86_400_000,
    metaMemoryIntrospectionInterval: 21_600_000,
    sleepConsolidationInterval: 3_600_000,
    telemetryCleanupInterval: 86_400_000,
    forgettingEventCleanupInterval: 86_400_000,
    memoryReviewCandidatesInterval: 86_400_000,
    memoryReviewCandidatesSchedulerEnabled: true,
    anchorAutoRefreshInterval: 21_600_000,
    anchorAutoRefreshEnabled: true,
    embeddingReconciliationInterval: 86_400_000,
    supersedeCandidateScanInterval: 86_400_000,
    supersedeCandidateScanEnabled: false,
    rejectionGateDriftCheckInterval: 86_400_000,
    maxBatchSize: 1000,
    enableLogging: true,
    enableNotifications: false,
    enableMetrics: true,
    maxConcurrentJobs: 3,
    jobTimeout: 100,
    retryAttempts: 3,
    retryDelay: 10,
  };

  const ctx: BatchRecurringScheduleContext = {
    config,
    hasSleepConsolidation: false,
    hasTelemetryCleanup: false,
    hasForgettingEventCleanup: false,
    hasJobRunCleanup: false,
    hasAnchorManager: false,
    scheduleJob: (name, _interval, job, _priority) => {
      if (name === 'cleanup') {
        cleanupJob = job;
      }
    },
    lastCompletedRunAt: () => null,
    lastExecution: new Map(),
    intervals: new Map(),
    jobExecutionCoordinator: {
      addJobToQueue: vi.fn(),
    } as unknown as BatchRecurringScheduleContext['jobExecutionCoordinator'],
    log: vi.fn(),
    runMemoryCleanup: vi.fn().mockResolvedValue({ success: true, processed: 0, errors: [], warnings: [] }),
    runMonitoring: vi.fn(),
    runHealthCheck: vi.fn(),
    runLogRotation: vi.fn(),
    runQualityMeasurementBatch: vi.fn(),
    runMetaMemoryIntrospection: vi.fn(),
    runMemoryReviewCandidatesJob: vi.fn(),
    runSleepConsolidationBatch: vi.fn(),
    runTelemetryCleanupBatch: vi.fn(),
    runForgettingEventCleanupBatch: vi.fn(),
    runJobRunCleanupBatch: vi.fn(),
    runAnchorAutoRefresh: vi.fn(),
    runEmbeddingReconciliation: vi.fn(),
    runSupersedeCandidateScan: vi.fn(),
    runRejectionGateDriftCheck: vi.fn(),
    ...overrides,
  };

  return { ctx, cleanupJob: () => cleanupJob() };
}

describe('batch-recurring-schedules wrappers (#1264)', () => {
  afterEach(() => vi.useRealTimers());

  it('cleanup wrapper returns what runMemoryCleanup resolves', async () => {
    const failedResult: BatchJobResult = { success: false, processed: 0, errors: ['cleanup failed'], warnings: [] };
    const runMemoryCleanup = vi.fn().mockResolvedValue(failedResult);
    const { ctx, cleanupJob } = createFakeContext({ runMemoryCleanup });

    scheduleCleanupJob(ctx);

    await expect(cleanupJob()).resolves.toEqual(failedResult);
    expect(runMemoryCleanup).toHaveBeenCalledOnce();
  });

  it('정리는 재기동을 여러 번 해도 마지막 성공 + 간격 전에는 돌지 않고, 간격이 지나면 돈다 (#2000)', () => {
    vi.useFakeTimers({ now: new Date('2026-12-09T00:00:00Z') });
    const interval = 86_400_000;
    const hour = 3_600_000;
    const lastSuccess = new Date(Date.now() - hour);
    const addJobToQueue = vi.fn();
    const intervals = new Map<string, ReturnType<typeof setInterval>>();
    const restart = () => {
      const { ctx } = createFakeContext({
        lastCompletedRunAt: () => lastSuccess,
        scheduleJob: (name, ms, job, priority, options) =>
          scheduleBatchJob({ jobExecutionCoordinator: { addJobToQueue }, intervals } as never, name, ms, job, priority, options),
      });
      scheduleCleanupJob({ ...ctx, config: { ...ctx.config, cleanupInterval: interval } });
    };

    for (let i = 0; i < 3; i++) {
      restart();
      vi.advanceTimersByTime(hour);
    }
    // 마지막 성공 + 간격(= 첫 기동 기준 23시간)의 직전까지는 한 번도 돌지 않는다
    vi.advanceTimersByTime(interval - hour - 3 * hour - 1);
    expect(addJobToQueue).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(addJobToQueue).toHaveBeenCalledWith('cleanup', expect.any(Function), 1, 0);
  });

  it('정리는 마지막 성공이 없거나 간격 이상 지났으면 기동 직후 바로 돈다 (#2000)', () => {
    vi.useFakeTimers({ now: new Date('2026-12-09T00:00:00Z') });
    const delayFor = (last: Date | null) => {
      const scheduleJob = vi.fn();
      const { ctx } = createFakeContext({ scheduleJob, lastCompletedRunAt: () => last });
      scheduleCleanupJob({ ...ctx, config: { ...ctx.config, cleanupInterval: 86_400_000 } });
      return (scheduleJob.mock.calls[0]![4] as { firstRunDelayMs: number }).firstRunDelayMs;
    };
    expect(delayFor(null)).toBe(0);
    expect(delayFor(new Date(Date.now() - 86_400_000))).toBe(0);
    expect(delayFor(new Date(Date.now() - 3_600_000))).toBe(82_800_000);
  });

  it('정리는 시계가 뒤로 가 마지막 성공이 미래여도 주기보다 오래 미루지 않는다 (#2005)', () => {
    vi.useFakeTimers({ now: new Date('2026-12-09T00:00:00Z') });
    const scheduleJob = vi.fn();
    const { ctx } = createFakeContext({ scheduleJob, lastCompletedRunAt: () => new Date(Date.now() + 5 * 86_400_000) });
    scheduleCleanupJob({ ...ctx, config: { ...ctx.config, cleanupInterval: 86_400_000 } });
    expect(scheduleJob.mock.calls[0]![4]).toEqual({ firstRunDelayMs: 86_400_000 });
    vi.useRealTimers();
  });

  it('registers embedding reconciliation on its configured recurring interval', async () => {
    const scheduleJob = vi.fn();
    const runEmbeddingReconciliation = vi.fn().mockResolvedValue({ success: true });
    const { ctx } = createFakeContext({ scheduleJob, runEmbeddingReconciliation });

    scheduleEmbeddingReconciliation(ctx);

    expect(scheduleJob).toHaveBeenCalledWith(
      'embedding_reconciliation',
      ctx.config.embeddingReconciliationInterval,
      expect.any(Function),
      8
    );
    const job = scheduleJob.mock.calls[0]?.[2] as () => Promise<unknown>;
    await job();
    expect(runEmbeddingReconciliation).toHaveBeenCalledOnce();
  });

  it('sleep consolidation wrapper returns batch result to coordinator (#1559)', async () => {
    const batchResult: BatchJobResult = {
      jobType: 'sleep_consolidation_batch',
      startTime: new Date(),
      endTime: new Date(),
      duration: 1,
      success: true,
      processed: 2,
      errors: [],
      warnings: [],
      details: { clustersProcessed: 2 },
    };
    let scheduledJob!: () => Promise<unknown>;
    const scheduleJob = vi.fn((_name, _interval, job) => {
      scheduledJob = job;
    });
    const runSleepConsolidationBatch = vi.fn().mockResolvedValue(batchResult);
    const { ctx } = createFakeContext({ scheduleJob, runSleepConsolidationBatch });

    scheduleSleepConsolidation(ctx);

    await expect(scheduledJob()).resolves.toEqual(batchResult);
    expect(runSleepConsolidationBatch).toHaveBeenCalledOnce();
  });

  it('supersede 후보 scan 은 flag 가 꺼져 있으면 예약하지 않고 켜면 설정 주기로 예약한다 (#1548)', async () => {
    const scheduleJob = vi.fn();
    const runSupersedeCandidateScan = vi.fn().mockResolvedValue({ success: true });
    const { ctx } = createFakeContext({ scheduleJob, runSupersedeCandidateScan });

    registerAllRecurringJobs(ctx);
    expect(scheduleJob.mock.calls.map(call => call[0])).not.toContain('supersede_candidate_scan');

    scheduleJob.mockClear();
    registerAllRecurringJobs({ ...ctx, config: { ...ctx.config, supersedeCandidateScanEnabled: true } });
    expect(scheduleJob).toHaveBeenCalledWith(
      'supersede_candidate_scan',
      ctx.config.supersedeCandidateScanInterval,
      expect.any(Function),
      8,
      { firstRunDelayMs: 0 }
    );

    const job = scheduleJob.mock.calls.find(call => call[0] === 'supersede_candidate_scan')?.[2] as () => Promise<unknown>;
    await job();
    expect(runSupersedeCandidateScan).toHaveBeenCalledOnce();
  });

  it('supersede 후보 scan 은 마지막 성공 + 간격까지만 첫 실행을 미루고 간격 이상으로는 미루지 않는다 (#1944)', () => {
    vi.useFakeTimers({ now: new Date('2026-12-04T00:00:00Z') });
    const interval = 86_400_000;
    const hour = 3_600_000;
    const delayFor = (lastSuccessAt: Date | null) => {
      const scheduleJob = vi.fn();
      const { ctx } = createFakeContext({ scheduleJob, lastCompletedRunAt: () => lastSuccessAt });
      scheduleSupersedeCandidateScan({ ...ctx, config: { ...ctx.config, supersedeCandidateScanInterval: interval } });
      return (scheduleJob.mock.calls[0]![4] as { firstRunDelayMs: number }).firstRunDelayMs;
    };

    expect(delayFor(new Date(Date.now() - 23 * hour))).toBe(hour);
    expect(delayFor(new Date(Date.now() - 2 * hour))).toBe(22 * hour);
    expect(delayFor(new Date(Date.now() - interval))).toBe(0);
    expect(delayFor(new Date(Date.now() - interval - 1000))).toBe(0);
    expect(delayFor(new Date(Date.now() + 5 * interval))).toBe(interval);
    expect(delayFor(null)).toBe(0);
    vi.useRealTimers();
  });

  it('수면 정리는 유료 판정이 켜져 있을 때만 기동 게이트를 건다 (#1944)', () => {
    vi.useFakeTimers({ now: new Date('2026-12-04T00:00:00Z') });
    const recent = new Date(Date.now() - 60_000);
    const optionsFor = (env: { judge: string; mode: string | undefined }) => {
      vi.stubEnv('CONSOLIDATION_JUDGE', env.judge);
      vi.stubEnv('CONSOLIDATION_MODE', env.mode);
      const scheduleJob = vi.fn();
      const { ctx } = createFakeContext({ scheduleJob, lastCompletedRunAt: () => recent });
      scheduleSleepConsolidation(ctx);
      return scheduleJob.mock.calls[0]![4];
    };

    expect(optionsFor({ judge: 'typesafe', mode: 'link' })).toEqual({ firstRunDelayMs: 3_600_000 - 60_000 });
    expect(optionsFor({ judge: 'off', mode: 'summarize' })).toEqual({ firstRunDelayMs: 3_600_000 - 60_000 });
    expect(optionsFor({ judge: 'off', mode: 'link' })).toBeUndefined();
    expect(optionsFor({ judge: 'off', mode: undefined })).toBeUndefined();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('기각 게이트 드리프트 점검은 flag 없이 설정 주기로 항상 예약한다 (#1681)', async () => {
    const scheduleJob = vi.fn();
    const runRejectionGateDriftCheck = vi.fn().mockResolvedValue({ success: true });
    const { ctx } = createFakeContext({ scheduleJob, runRejectionGateDriftCheck });

    registerAllRecurringJobs(ctx);
    expect(scheduleJob).toHaveBeenCalledWith(
      'rejection_gate_drift_check',
      ctx.config.rejectionGateDriftCheckInterval,
      expect.any(Function),
      9
    );

    const job = scheduleJob.mock.calls.find(call => call[0] === 'rejection_gate_drift_check')?.[2] as () => Promise<unknown>;
    await job();
    expect(runRejectionGateDriftCheck).toHaveBeenCalledOnce();
  });
});
