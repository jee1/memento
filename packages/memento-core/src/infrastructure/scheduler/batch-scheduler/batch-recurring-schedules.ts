import type { BatchJobConfig, BatchJobResult } from './batch-scheduler-types.js';
import type { BatchJobExecutionCoordinator } from './batch-job-execution-coordinator.js';
import type { ScheduleBatchJobOptions } from './batch-scheduler-interval.js';
import { isClusterJudgeEnabled } from '../../../shared/config/cluster-judge-config.js';
import { getConsolidationMode } from '../../../shared/config/consolidation-mode-config.js';

export interface BatchRecurringScheduleContext {
  readonly config: BatchJobConfig;
  readonly hasSleepConsolidation: boolean;
  readonly hasTelemetryCleanup: boolean;
  readonly hasForgettingEventCleanup: boolean;
  readonly hasJobRunCleanup: boolean;
  readonly hasAnchorManager: boolean;
  scheduleJob: (name: string, interval: number, job: () => Promise<unknown>, priority: number, options?: ScheduleBatchJobOptions) => void;
  /** job_run 에서 실제로 끝난 마지막 실행의 시작 시각. DB 가 없거나 기록이 없으면 null (#1944). */
  lastCompletedRunAt: (jobName: string) => Date | null;
  readonly lastExecution: Map<string, Date>;
  readonly intervals: Map<string, ReturnType<typeof setInterval>>;
  readonly jobExecutionCoordinator: BatchJobExecutionCoordinator;
  log: (message: string, data?: unknown, level?: 'info' | 'warn' | 'error') => void;
  runMemoryCleanup: () => Promise<BatchJobResult>;
  runMonitoring: () => Promise<BatchJobResult>;
  runHealthCheck: () => Promise<BatchJobResult>;
  runLogRotation: () => Promise<BatchJobResult>;
  runQualityMeasurementBatch: () => Promise<BatchJobResult>;
  runMetaMemoryIntrospection: () => Promise<BatchJobResult>;
  runMemoryReviewCandidatesJob: () => Promise<BatchJobResult>;
  runSleepConsolidationBatch: () => Promise<BatchJobResult>;
  runTelemetryCleanupBatch: () => Promise<BatchJobResult>;
  runForgettingEventCleanupBatch: () => Promise<BatchJobResult>;
  runJobRunCleanupBatch: () => Promise<BatchJobResult>;
  runAnchorAutoRefresh: () => Promise<BatchJobResult>;
  runEmbeddingReconciliation: () => Promise<BatchJobResult>;
  runSupersedeCandidateScan: () => Promise<BatchJobResult>;
  runRejectionGateDriftCheck: () => Promise<BatchJobResult>;
}

export function scheduleCleanupJob(ctx: BatchRecurringScheduleContext): void {
  // 재기동마다 돌면 실행당 소프트 삭제 상한(#2000)이 배포 횟수만큼 곱해진다. 마지막 성공 + 간격까지 첫 실행을 미룬다.
  // 시계가 뒤로 가 마지막 성공이 미래로 찍히면 지연은 간격으로 잘린다. 그 시각 전에 재기동이 반복되면 어긋난 만큼 더 밀린다(공용 firstRunDelayMs, #1944).
  const interval = ctx.config.cleanupInterval;
  ctx.scheduleJob('cleanup', interval, () => ctx.runMemoryCleanup(), 1, {
    firstRunDelayMs: firstRunDelayMs(ctx, 'cleanup', interval),
  });
}

export function scheduleMonitoringJob(ctx: BatchRecurringScheduleContext): void {
  ctx.scheduleJob('monitoring', ctx.config.monitoringInterval, () => ctx.runMonitoring(), 2);
}

export function scheduleHealthcheckJob(ctx: BatchRecurringScheduleContext): void {
  ctx.scheduleJob('healthcheck', ctx.config.healthCheckInterval, () => ctx.runHealthCheck(), 3);
}

function scheduleCoreMaintenanceJobs(ctx: BatchRecurringScheduleContext): void {
  scheduleCleanupJob(ctx);
  scheduleMonitoringJob(ctx);
  scheduleHealthcheckJob(ctx);
}

/** Issue #834: restart registry — schedule log_rotation alone. */
export function scheduleLogRotation(ctx: BatchRecurringScheduleContext): void {
  ctx.scheduleJob(
    'log_rotation',
    ctx.config.logRotationInterval,
    () => ctx.runLogRotation(),
    5
  );
}

/** Issue #834: restart registry — schedule meta_memory_introspection alone. */
export function scheduleMetaMemoryIntrospection(ctx: BatchRecurringScheduleContext): void {
  ctx.scheduleJob(
    'meta_memory_introspection',
    ctx.config.metaMemoryIntrospectionInterval,
    () => ctx.runMetaMemoryIntrospection(),
    6
  );
}

function scheduleConsolidationRelationAndLogJobs(ctx: BatchRecurringScheduleContext): void {
  scheduleLogRotation(ctx);
}

export function scheduleQualityMeasurement(ctx: BatchRecurringScheduleContext): void {
  if (ctx.config.qualityMeasurementHour !== undefined) {
    const checkAndRun = () => {
      const now = new Date();
      const currentHour = now.getHours();
      if (currentHour === ctx.config.qualityMeasurementHour) {
        const lastExecution = ctx.lastExecution.get('quality_measurement_batch');
        const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        if (!lastExecution || lastExecution < today) {
          ctx.jobExecutionCoordinator.addJobToQueue(
            'quality_measurement_batch',
            () => ctx.runQualityMeasurementBatch(),
            7,
            0
          );
        }
      }
    };
    const checkInterval = 60 * 60 * 1000;
    const intervalId = setInterval(checkAndRun, checkInterval);
    ctx.intervals.set('quality_measurement_batch', intervalId);
    checkAndRun();
  } else {
    ctx.scheduleJob(
      'quality_measurement_batch',
      ctx.config.qualityMeasurementInterval,
      () => ctx.runQualityMeasurementBatch(),
      7
    );
  }
}

function scheduleAugmentationAndTelemetryJobs(ctx: BatchRecurringScheduleContext): void {
  scheduleQualityMeasurement(ctx);
  if (ctx.hasSleepConsolidation) {
    scheduleSleepConsolidation(ctx);
  }
  if (ctx.hasTelemetryCleanup) {
    scheduleTelemetryCleanup(ctx);
  }
  if (ctx.hasForgettingEventCleanup) {
    scheduleForgettingEventCleanup(ctx);
  }
  if (ctx.hasJobRunCleanup) {
    scheduleJobRunCleanup(ctx);
  }
}

export function scheduleMemoryReviewCandidatesInterval(ctx: BatchRecurringScheduleContext): void {
  ctx.scheduleJob(
    'memory_review_candidates',
    ctx.config.memoryReviewCandidatesInterval,
    () => ctx.runMemoryReviewCandidatesJob(),
    8
  );
}

function scheduleMetaMemoryAndReviewJobs(ctx: BatchRecurringScheduleContext): void {
  scheduleMetaMemoryIntrospection(ctx);
  if (ctx.config.memoryReviewCandidatesSchedulerEnabled) {
    scheduleMemoryReviewCandidatesInterval(ctx);
  } else {
    ctx.log('memory_review_candidates periodic schedule disabled (MEMORY_REVIEW_CANDIDATES_SCHEDULER_ENABLED=false)', {
      level: 'info'
    });
  }
}

/** 군집 판정기(typesafe)나 요약 모드(summarize)가 켜져 있으면 실행마다 유료 모델을 부른다. link 모드에 판정기 꺼짐이면 로컬 계산뿐이다. */
function sleepConsolidationCallsPaidModel(): boolean {
  return isClusterJudgeEnabled() || getConsolidationMode() === 'summarize';
}

export function scheduleSleepConsolidation(ctx: BatchRecurringScheduleContext): void {
  const interval = ctx.config.sleepConsolidationInterval;
  ctx.scheduleJob(
    'sleep_consolidation_batch',
    interval,
    () => ctx.runSleepConsolidationBatch(),
    8,
    sleepConsolidationCallsPaidModel()
      ? { firstRunDelayMs: firstRunDelayMs(ctx, 'sleep_consolidation_batch', interval) }
      : undefined
  );
}

export function scheduleTelemetryCleanup(ctx: BatchRecurringScheduleContext): void {
  ctx.scheduleJob(
    'telemetry_cleanup_batch',
    ctx.config.telemetryCleanupInterval,
    () => ctx.runTelemetryCleanupBatch(),
    9
  );
}

export function scheduleForgettingEventCleanup(ctx: BatchRecurringScheduleContext): void {
  ctx.scheduleJob(
    'forgetting_event_cleanup_batch',
    ctx.config.forgettingEventCleanupInterval,
    () => ctx.runForgettingEventCleanupBatch(),
    9
  );
}

export function scheduleJobRunCleanup(ctx: BatchRecurringScheduleContext): void {
  ctx.scheduleJob(
    'job_run_cleanup_batch',
    ctx.config.jobRunCleanupInterval,
    () => ctx.runJobRunCleanupBatch(),
    9
  );
}

export function scheduleAnchorAutoRefresh(ctx: BatchRecurringScheduleContext): void {
  ctx.scheduleJob(
    'anchor_auto_refresh',
    ctx.config.anchorAutoRefreshInterval,
    () => ctx.runAnchorAutoRefresh(),
    9
  );
}

export function scheduleEmbeddingReconciliation(ctx: BatchRecurringScheduleContext): void {
  ctx.scheduleJob(
    'embedding_reconciliation',
    ctx.config.embeddingReconciliationInterval,
    () => ctx.runEmbeddingReconciliation(),
    8
  );
}

/**
 * 모델 판정을 부르는 잡은 재기동마다 바로 돌지 않는다. 마지막 성공 실행 뒤 간격이 안 지났으면
 * 기동 때 건너뛰고 첫 실행을 (마지막 성공 + 간격) 시각으로 미룬다 (#1944). 마지막 성공이 미래로 찍혀 있어도
 * 지연은 간격을 넘기지 않는다. 수동 실행은 이 경로를 타지 않는다.
 * 판정이 429 로 밀리거나 모델이 없어 실제로 안 돈 실행은 success=1 이어도 근거가 되지 않는다(lastCompletedStartedAt).
 * minDelayMs 는 기록과 상관없이 지킬 최소 지연이다. 로그에는 실제로 거는 지연을 남긴다.
 */
export function firstRunDelayMs(
  ctx: Pick<BatchRecurringScheduleContext, 'lastCompletedRunAt' | 'log'>,
  jobName: string,
  interval: number,
  minDelayMs = 0
): number {
  const last = ctx.lastCompletedRunAt(jobName);
  if (last === null) {
    return minDelayMs;
  }
  const delay = Math.max(Math.min(last.getTime() + interval - Date.now(), interval), minDelayMs);
  if (delay > minDelayMs) {
    ctx.log(`${jobName} startup run deferred ${delay}ms: last completed run ${last.toISOString()} is within ${interval}ms`, undefined, 'info');
  }
  return Math.max(delay, 0);
}

export function scheduleSupersedeCandidateScan(ctx: BatchRecurringScheduleContext): void {
  const interval = ctx.config.supersedeCandidateScanInterval;
  ctx.scheduleJob(
    'supersede_candidate_scan',
    interval,
    () => ctx.runSupersedeCandidateScan(),
    8,
    { firstRunDelayMs: firstRunDelayMs(ctx, 'supersede_candidate_scan', interval) }
  );
}

export function scheduleRejectionGateDriftCheck(ctx: BatchRecurringScheduleContext): void {
  ctx.scheduleJob(
    'rejection_gate_drift_check',
    ctx.config.rejectionGateDriftCheckInterval,
    () => ctx.runRejectionGateDriftCheck(),
    9
  );
}

export function registerAllRecurringJobs(ctx: BatchRecurringScheduleContext): void {
  scheduleCoreMaintenanceJobs(ctx);
  scheduleConsolidationRelationAndLogJobs(ctx);
  scheduleAugmentationAndTelemetryJobs(ctx);
  scheduleMetaMemoryAndReviewJobs(ctx);
  scheduleEmbeddingReconciliation(ctx);
  scheduleRejectionGateDriftCheck(ctx);
  if (ctx.config.supersedeCandidateScanEnabled) {
    scheduleSupersedeCandidateScan(ctx);
  } else {
    ctx.log('supersede_candidate_scan schedule disabled (SUPERSEDE_CANDIDATE_SCAN_ENABLED=false)', { level: 'info' });
  }
  if (ctx.config.anchorAutoRefreshEnabled && ctx.hasAnchorManager) {
    scheduleAnchorAutoRefresh(ctx);
  } else {
    ctx.log('anchor_auto_refresh schedule disabled (ANCHOR_AUTO_REFRESH_ENABLED=false or anchorManager not available)', {
      level: 'info'
    });
  }
}
