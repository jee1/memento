import type Database from 'better-sqlite3';
import type { ForgettingPolicyService } from '../../../domains/forgetting/services/forgetting-policy-service.js';
import type { PerformanceMonitor } from '../../../domains/monitoring/services/performance-monitor.js';
import type { IntrospectionScanCache } from '../../../domains/memory/introspection/introspection-scan-cache.js';
import type { SleepConsolidationService } from '../../../domains/consolidation/services/sleep-consolidation-service.js';
import type { TelemetryRepository } from '../../../domains/telemetry/repositories/telemetry-repository.js';
import type { AnchorManager } from '../../../domains/anchor/services/anchor/anchor-manager.js';
import type { BatchJobConfig, BatchJobResult } from './batch-scheduler-types.js';
import type { BatchJobExecutionCoordinator } from './batch-job-execution-coordinator.js';
import type { JobQueue } from '../job-queue.js';
import type { HealthChecker } from '../health-checker.js';
import type { FileLogger } from '../file-logger.js';
import type { QualityMeasurementBatchJob } from '../jobs/quality-measurement-batch-job.js';
import type { SleepConsolidationBatchJob } from '../jobs/sleep-consolidation-batch-job.js';
import type { TelemetryCleanupBatchJob } from '../jobs/telemetry-cleanup-batch-job.js';
import type { ForgettingEventCleanupBatchJob } from '../jobs/forgetting-event-cleanup-batch-job.js';
import type { JobRunCleanupBatchJob } from '../jobs/job-run-cleanup-batch-job.js';
import type {
  BatchSchedulerLogMethod,
  BatchSchedulerRunContext,
  MutableJobRef
} from '../handlers/batch-scheduler-run-context.js';
import type { BatchRecurringScheduleContext } from './batch-recurring-schedules.js';
import type { ScheduleBatchJobOptions } from './batch-scheduler-interval.js';
import { JobRunRepository } from '../repositories/job-run-repository.js';

export interface BatchSchedulerContextSource {
  db: Database.Database | null;
  config: BatchJobConfig;
  forgettingService: ForgettingPolicyService;
  performanceMonitor: PerformanceMonitor;
  healthChecker: HealthChecker;
  jobQueue: JobQueue;
  fileLogger: FileLogger;
  introspectionScanCache: IntrospectionScanCache | null;
  sleepConsolidationService: SleepConsolidationService | null;
  telemetryCleanupRepository: TelemetryRepository | null;
  qualityMeasurementBatchJob: QualityMeasurementBatchJob | null;
  sleepConsolidationBatchJob: SleepConsolidationBatchJob | null;
  telemetryCleanupBatchJob: TelemetryCleanupBatchJob | null;
  forgettingEventCleanupBatchJob: ForgettingEventCleanupBatchJob | null;
  jobRunCleanupBatchJob: JobRunCleanupBatchJob | null;
  lastExecution: Map<string, Date>;
  totalExecutions: Map<string, number>;
  anchorManager: AnchorManager | null;
  log: BatchSchedulerLogMethod;
  emitMemoryReviewCandidatesRunRecord: (result: BatchJobResult) => Promise<void>;
}

export interface BatchSchedulerRecurringContextSource extends BatchSchedulerContextSource {
  intervals: Map<string, ReturnType<typeof setInterval>>;
  jobExecutionCoordinator: BatchJobExecutionCoordinator;
  scheduleJob: (name: string, interval: number, job: () => Promise<unknown>, priority: number, options?: ScheduleBatchJobOptions) => void;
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

function createMutableJobRef<T>(
  getValue: () => T | null,
  setValue: (value: T | null) => void
): MutableJobRef<T> {
  return {
    get current() {
      return getValue();
    },
    set current(v) {
      setValue(v);
    }
  };
}

export function buildBatchSchedulerRunContext(source: BatchSchedulerContextSource): BatchSchedulerRunContext {
  return {
    db: source.db,
    config: source.config,
    forgettingService: source.forgettingService,
    performanceMonitor: source.performanceMonitor,
    healthChecker: source.healthChecker,
    jobQueue: source.jobQueue,
    fileLogger: source.fileLogger,
    introspectionScanCache: source.introspectionScanCache,
    sleepConsolidationService: source.sleepConsolidationService,
    telemetryCleanupRepository: source.telemetryCleanupRepository,
    qualityMeasurementBatchJob: createMutableJobRef(
      () => source.qualityMeasurementBatchJob,
      v => { source.qualityMeasurementBatchJob = v; }
    ),
    sleepConsolidationBatchJob: createMutableJobRef(
      () => source.sleepConsolidationBatchJob,
      v => { source.sleepConsolidationBatchJob = v; }
    ),
    telemetryCleanupBatchJob: createMutableJobRef(
      () => source.telemetryCleanupBatchJob,
      v => { source.telemetryCleanupBatchJob = v; }
    ),
    forgettingEventCleanupBatchJob: createMutableJobRef(
      () => source.forgettingEventCleanupBatchJob,
      v => { source.forgettingEventCleanupBatchJob = v; }
    ),
    jobRunCleanupBatchJob: createMutableJobRef(
      () => source.jobRunCleanupBatchJob,
      v => { source.jobRunCleanupBatchJob = v; }
    ),
    lastExecution: source.lastExecution,
    totalExecutions: source.totalExecutions,
    anchorManager: source.anchorManager,
    log: source.log,
    emitMemoryReviewCandidatesRunRecord: source.emitMemoryReviewCandidatesRunRecord
  };
}

export function buildBatchRecurringScheduleContext(
  source: BatchSchedulerRecurringContextSource
): BatchRecurringScheduleContext {
  return {
    config: source.config,
    hasSleepConsolidation: source.sleepConsolidationService != null,
    hasTelemetryCleanup: source.telemetryCleanupRepository != null,
    hasForgettingEventCleanup: source.db != null,
    hasJobRunCleanup: source.db != null,
    hasAnchorManager: source.anchorManager != null,
    scheduleJob: source.scheduleJob,
    lastCompletedRunAt: jobName => {
      if (!source.db) {
        return null;
      }
      try {
        const startedAt = new JobRunRepository().lastCompletedStartedAt(source.db, jobName);
        return startedAt ? new Date(startedAt) : null;
      } catch {
        return null;
      }
    },
    lastExecution: source.lastExecution,
    intervals: source.intervals,
    jobExecutionCoordinator: source.jobExecutionCoordinator,
    log: (message, data, level) => source.log(message, data, level ?? 'info'),
    runMemoryCleanup: () => source.runMemoryCleanup(),
    runMonitoring: () => source.runMonitoring(),
    runHealthCheck: () => source.runHealthCheck(),
    runLogRotation: () => source.runLogRotation(),
    runQualityMeasurementBatch: () => source.runQualityMeasurementBatch(),
    runMetaMemoryIntrospection: () => source.runMetaMemoryIntrospection(),
    runMemoryReviewCandidatesJob: () => source.runMemoryReviewCandidatesJob(),
    runSleepConsolidationBatch: () => source.runSleepConsolidationBatch(),
    runTelemetryCleanupBatch: () => source.runTelemetryCleanupBatch(),
    runForgettingEventCleanupBatch: () => source.runForgettingEventCleanupBatch(),
    runJobRunCleanupBatch: () => source.runJobRunCleanupBatch(),
    runAnchorAutoRefresh: () => source.runAnchorAutoRefresh(),
    runEmbeddingReconciliation: () => source.runEmbeddingReconciliation(),
    runSupersedeCandidateScan: () => source.runSupersedeCandidateScan(),
    runRejectionGateDriftCheck: () => source.runRejectionGateDriftCheck()
  };
}
