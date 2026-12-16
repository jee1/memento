/* Batch job scheduler: async augmentation pipeline. See docs/architecture/async-augmentation-pipeline.md */

import type { IBatchScheduler } from '../../../shared/interfaces/batch-scheduler.interface.js';
import type { RuntimeDiagnosticsLogger } from '../../../domains/monitoring/services/runtime-diagnostics-logger.js';
import Database from 'better-sqlite3';
import type { IReflexionWorker } from '../../../shared/interfaces/reflexion-worker.interface.js';
import { JobQueue } from '../job-queue.js';
import { RetryManager } from '../../../shared/utils/retry-manager.js';
import { HealthChecker } from '../health-checker.js';
import { FileLogger } from '../file-logger.js';
import type { SleepConsolidationService } from '../../../domains/consolidation/services/sleep-consolidation-service.js';
import type { TelemetryRepository } from '../../../domains/telemetry/repositories/telemetry-repository.js';
import type { IntrospectionScanCache } from '../../../domains/memory/introspection/introspection-scan-cache.js';
import type { AnchorManager } from '../../../domains/anchor/services/anchor/anchor-manager.js';
import { CheckpointMode, type WalCheckpointScheduler } from '../../database/wal-checkpoint-scheduler.js';
import type { DatabaseLockMonitor } from '../../database/database-lock-monitor.js';
import type { BatchJobConfig, BatchJobResult, SchedulerStatus } from './batch-scheduler-types.js';
import { BatchJobAlreadyRunningError } from './batch-scheduler-types.js';
import { runModelMigrationLoop } from '../jobs/model-migration-loop.js';
import { countModelDrift } from '../jobs/embedding-reconciliation-batch-job.js';
import { resolveTargetProvider } from '../handlers/batch-scheduler-embedding-handlers.js';
import { mementoConfig } from '../../../shared/config/index.js';
import { startBatchScheduler, stopBatchScheduler } from './batch-scheduler-lifecycle.js';
import {
  buildBatchSchedulerRecurringScheduleContextFromSource,
  createBatchSchedulerWiring,
  emitBatchSchedulerMemoryReviewCandidatesRunRecord,
  getBatchSchedulerContextSource,
  getBatchSchedulerRecurringContextSource,
  logBatchScheduler,
  writeBatchSchedulerDiagnostics,
  type BatchSchedulerDependencyOverrides,
  type BatchSchedulerRecurringState,
  type BatchSchedulerServiceState
} from './batch-scheduler-service-wiring.js';
import {
  addBatchSchedulerJob,
  clearBatchSchedulerJobProcessorInterval,
  createBatchSchedulerJobRunnerCallbacks,
  scheduleBatchSchedulerJob,
  startBatchSchedulerJobProcessor,
  waitForBatchSchedulerJobs,
  type BatchSchedulerJobProcessorState,
} from './batch-scheduler-job-processor.js';
import {
  isBatchSchedulerJobQueued,
  isBatchSchedulerJobRunning,
  pauseBatchSchedulerJob,
  restartBatchSchedulerJob,
  resumeBatchSchedulerJob,
  runBatchSchedulerJob,
  stopBatchSchedulerJob
} from './batch-scheduler-job-control.js';
import { isRegisteredManualBatchJobType } from './batch-scheduler-job-runners.js';
import type { ScheduleBatchJobOptions } from './batch-scheduler-interval.js';
import { firstRunDelayMs } from './batch-recurring-schedules.js';
import {
  checkBatchSchedulerSchedulerHealth,
  getBatchSchedulerDetailedStatsReport,
  getBatchSchedulerLastJobRunMeta,
  getBatchSchedulerStatus,
  updateBatchSchedulerConfig,
  type BatchSchedulerStatusState
} from './batch-scheduler-status.js';

/** 운영 DB(약 300MB)에서 전체 ANALYZE 는 0.4초다. 하루마다 (#1971). */
const QUERY_PLANNER_STATS_INTERVAL_MS = 24 * 60 * 60 * 1000;
/**
 * 기동 직후 부하 구간과 잠깐 떴다 지는 stdio 프로세스에서는 돌지 않게 최소 10분 미룬다.
 * 통계는 DB 에 남으므로 앞 프로세스가 하루 안에 쟀으면 그 하루가 찰 때까지 미룬다.
 */
const QUERY_PLANNER_STATS_MIN_FIRST_RUN_DELAY_MS = 10 * 60 * 1000;

const AGENT_SESSION_SWEEP_JOB = 'agent_session_sweep';
/** 만료 판정 기준(MEMENTO_AGENT_SESSION_ABANDONED_TTL_MS, 기본 하루)보다 훨씬 짧게. 상태 색인 하나를 읽는다. */
const AGENT_SESSION_SWEEP_INTERVAL_MS = 15 * 60 * 1000;

/** memento_schema_version.applied_at(UTC, 'YYYY-MM-DD HH:MM:SS')이 since 이후인지. 읽지 못하면 바뀐 것으로 본다. */
function schemaChangedSince(db: Database.Database, since: Date): boolean {
  try {
    const row = db.prepare('SELECT MAX(applied_at) AS at FROM memento_schema_version').get() as { at: string | null } | undefined;
    if (!row?.at) {
      return false;
    }
    const appliedAt = new Date(`${row.at.replace(' ', 'T')}Z`);
    return Number.isNaN(appliedAt.getTime()) || appliedAt.getTime() >= since.getTime();
  } catch {
    return true;
  }
}

/** Async augmentation pipeline worker; groups config, intervals, and failure handling. */
/** 만료 세션 정리. shouldStop 이 참이면 다음 묶음을 돌지 않고, 정리한 세션 수로 끝난다. */
export type AgentSessionSweep = (shouldStop: () => boolean) => Promise<number>;

export class BatchScheduler implements IBatchScheduler {
  private static readonly MODEL_MIGRATION_RETRY_MS = 5_000;
  private config: BatchJobConfig;
  private forgettingService: BatchSchedulerServiceState['forgettingService'];
  private performanceMonitor: BatchSchedulerServiceState['performanceMonitor'];
  private reflexionWorker: IReflexionWorker | null = null;
  private walCheckpointScheduler: Pick<WalCheckpointScheduler, 'checkpointNow'> | null = null;
  private databaseLockMonitor: Pick<DatabaseLockMonitor, 'probe'> | null = null;
  private agentSessionSweep: AgentSessionSweep | null = null;
  private db: Database.Database | null = null;
  private intervals: Map<string, ReturnType<typeof setInterval>> = new Map();
  private readonly infrastructureJobs = new Map<
    string,
    { interval: number; job: () => Promise<unknown>; priority: number }
  >();
  /** Issue #834: schedule jobs paused via admin (interval cleared; in-flight not killed). */
  private pausedJobs: Set<string> = new Set();
  private modelMigration: Promise<void> | null = null;
  private isRunning = false;
  private startTime: Date | null = null;
  private lastExecution: Map<string, Date> = new Map();
  private lastJobRunMeta: Map<string, { at: Date; success: boolean; durationMs: number }> = new Map();
  private totalExecutions: Map<string, number> = new Map();
  private introspectionScanCache: IntrospectionScanCache | null = null;
  private jobProcessorState: BatchSchedulerJobProcessorState = { jobProcessorInterval: null };

  private jobQueue: JobQueue;
  private retryManager: RetryManager;
  private healthChecker: HealthChecker;
  private fileLogger: FileLogger;
  private qualityMeasurementBatchJob: BatchSchedulerServiceState['qualityMeasurementBatchJob'] = null;
  private sleepConsolidationService: SleepConsolidationService | null = null;
  private sleepConsolidationBatchJob: BatchSchedulerServiceState['sleepConsolidationBatchJob'] = null;
  private telemetryCleanupRepository: TelemetryRepository | null = null;
  private telemetryCleanupBatchJob: BatchSchedulerServiceState['telemetryCleanupBatchJob'] = null;
  private forgettingEventCleanupBatchJob: BatchSchedulerServiceState['forgettingEventCleanupBatchJob'] = null;
  private jobRunCleanupBatchJob: BatchSchedulerServiceState['jobRunCleanupBatchJob'] = null;
  private diagnosticsLogger?: Pick<RuntimeDiagnosticsLogger, 'writeEvent'>;
  private anchorManager: AnchorManager | null = null;
  private jobExecutionCoordinator!: ReturnType<typeof createBatchSchedulerWiring>['jobExecutionCoordinator'];

  constructor(
    config?: Partial<BatchJobConfig>,
    dependencies?: BatchSchedulerDependencyOverrides
  ) {
    const wiring = createBatchSchedulerWiring(config, dependencies, {
      getConfig: () => this.config,
      getIsRunning: () => this.isRunning,
      lastExecution: this.lastExecution,
      totalExecutions: this.totalExecutions,
      lastJobRunMeta: this.lastJobRunMeta,
      writeDiagnosticsEvent: e => this.writeDiagnosticsEvent(e),
      log: (m, d, l) => this.log(m, d, l),
      checkSchedulerHealth: () => this.checkSchedulerHealth(),
      getDb: () => this.db
    });

    this.config = wiring.config;
    this.forgettingService = wiring.forgettingService;
    this.performanceMonitor = wiring.performanceMonitor;
    this.jobQueue = wiring.jobQueue;
    this.retryManager = wiring.retryManager;
    this.healthChecker = wiring.healthChecker;
    this.fileLogger = wiring.fileLogger;
    this.diagnosticsLogger = wiring.diagnosticsLogger;
    this.jobExecutionCoordinator = wiring.jobExecutionCoordinator;
  }

  private getServiceState(): BatchSchedulerServiceState {
    return {
      db: this.db,
      config: this.config,
      forgettingService: this.forgettingService,
      performanceMonitor: this.performanceMonitor,
      healthChecker: this.healthChecker,
      jobQueue: this.jobQueue,
      fileLogger: this.fileLogger,
      introspectionScanCache: this.introspectionScanCache,
      sleepConsolidationService: this.sleepConsolidationService,
      telemetryCleanupRepository: this.telemetryCleanupRepository,
      qualityMeasurementBatchJob: this.qualityMeasurementBatchJob,
      sleepConsolidationBatchJob: this.sleepConsolidationBatchJob,
      telemetryCleanupBatchJob: this.telemetryCleanupBatchJob,
      forgettingEventCleanupBatchJob: this.forgettingEventCleanupBatchJob,
      jobRunCleanupBatchJob: this.jobRunCleanupBatchJob,
      lastExecution: this.lastExecution,
      totalExecutions: this.totalExecutions,
      anchorManager: this.anchorManager,
      diagnosticsLogger: this.diagnosticsLogger,
      startTime: this.startTime
    };
  }

  private getRecurringState(): BatchSchedulerRecurringState {
    return {
      intervals: this.intervals,
      jobExecutionCoordinator: this.jobExecutionCoordinator
    };
  }

  private getStatusState(): BatchSchedulerStatusState {
    return {
      isRunning: this.isRunning,
      intervals: this.intervals,
      lastExecution: this.lastExecution,
      totalExecutions: this.totalExecutions,
      startTime: this.startTime,
      config: this.config,
      pausedJobs: this.pausedJobs,
    };
  }

  private getJobRunnerCallbacks() {
    return {
      scheduleJob: (name: string, interval: number, job: () => Promise<unknown>, priority: number, options?: ScheduleBatchJobOptions) =>
        this.scheduleJob(name, interval, job, priority, options),
      runMemoryCleanup: () => this.runMemoryCleanup(),
      runMemoryReviewCandidatesJob: () => this.runMemoryReviewCandidatesJob(),
      runMonitoring: () => this.runMonitoring(),
      runHealthCheck: () => this.runHealthCheck(),
      runMetaMemoryIntrospection: () => this.runMetaMemoryIntrospection(),
      runQualityMeasurementBatch: () => this.runQualityMeasurementBatch(),
      runLogRotation: () => this.runLogRotation(),
      runSleepConsolidationBatch: () => this.runSleepConsolidationBatch(),
      runTelemetryCleanupBatch: () => this.runTelemetryCleanupBatch(),
      runForgettingEventCleanupBatch: () => this.runForgettingEventCleanupBatch(),
      runJobRunCleanupBatch: () => this.runJobRunCleanupBatch(),
      runAnchorAutoRefresh: () => this.runAnchorAutoRefresh(),
      runEmbeddingReconciliation: () => this.runEmbeddingReconciliation(),
      runSupersedeCandidateScan: () => this.runSupersedeCandidateScan(),
      runRejectionGateDriftCheck: () => this.runRejectionGateDriftCheck()
    };
  }

  private getRecurringContextSource() {
    return getBatchSchedulerRecurringContextSource(
      this.getServiceState(),
      this.getRecurringState(),
      this.getJobRunnerCallbacks(),
      this.log.bind(this),
      this.emitMemoryReviewCandidatesRunRecord.bind(this)
    );
  }

  async start(
    db: Database.Database,
    reflexionWorker?: IReflexionWorker,
    registerBatchJobs = true
  ): Promise<void> {
    if (this.isRunning) {
      throw new Error('BatchScheduler is already running');
    }

    await startBatchScheduler({
      config: this.config,
      jobQueue: this.jobQueue,
      healthChecker: this.healthChecker,
      performanceMonitor: this.performanceMonitor,
      log: this.log.bind(this),
      writeDiagnosticsEvent: e => this.writeDiagnosticsEvent(e),
      getRecurringContextSource: () => this.getRecurringContextSource(),
      startJobProcessor: () => this.startJobProcessor(),
      setState: ({ db: nextDb, isRunning, startTime, reflexionWorker: worker }) => {
        this.db = nextDb;
        this.isRunning = isRunning;
        this.startTime = startTime;
        this.reflexionWorker = worker ?? null;
      }
    }, db, reflexionWorker, registerBatchJobs);

    this.scheduleInfrastructureMaintenanceJobs(registerBatchJobs);
  }

  private scheduleInfrastructureJob(
    name: string,
    interval: number,
    job: () => Promise<unknown>,
    priority: number,
    options?: ScheduleBatchJobOptions
  ): void {
    this.infrastructureJobs.set(name, { interval, job, priority });
    this.scheduleJob(name, interval, job, priority, options);
  }

  private scheduleInfrastructureMaintenanceJobs(registerBatchJobs: boolean): void {
    this.infrastructureJobs.clear();

    const walCheckpointScheduler = this.walCheckpointScheduler;
    if (walCheckpointScheduler) {
      this.scheduleInfrastructureJob('wal_checkpoint', this.config.walCheckpointInterval, async () => {
        const result = await walCheckpointScheduler.checkpointNow(CheckpointMode.PASSIVE);
        if (!result.success) {
          throw result.error ?? new Error(`WAL checkpoint failed: busy=${result.busy}`);
        }
      }, 2);
    }

    const databaseLockMonitor = this.databaseLockMonitor;
    if (databaseLockMonitor) {
      this.scheduleInfrastructureJob('lock_monitor', this.config.lockMonitorInterval, async () => {
        await databaseLockMonitor.probe();
      }, 2);
    }

    const reflexionWorker = this.reflexionWorker;
    if (reflexionWorker) {
      this.scheduleInfrastructureJob('reflexion_cleanup', this.config.reflexionCleanupInterval, async () => {
        reflexionWorker.cleanupDuplicateWindow();
      }, 3);
      this.scheduleInfrastructureJob('reflexion_healthcheck', this.config.reflexionHealthCheckInterval, async () => {
        reflexionWorker.performHealthCheck();
      }, 3);
    }

    this.scheduleAgentSessionSweep();

    const db = this.db;
    if (db && registerBatchJobs) {
      // 계획기 통계는 검색이 쓰는 이 연결에서 모은다. 다른 연결의 ANALYZE 는 이 연결이 다시 열릴 때까지 안 보인다.
      // PRAGMA optimize 는 운영 사본에서 부분 색인 통계 하나만 틀어진 경우를 고치지 못했다 (#1971).
      this.scheduleInfrastructureJob('query_planner_stats', QUERY_PLANNER_STATS_INTERVAL_MS, async () => {
        db.exec('ANALYZE');
      }, 3, { firstRunDelayMs: this.queryPlannerStatsFirstRunDelayMs(db) });
    }
  }

  /** 배치 잡을 끈 설치에서도 돈다. 그 전에는 세션 요청마다 돌던 정리다. */
  private scheduleAgentSessionSweep(): void {
    stopBatchSchedulerJob(this.intervals, () => {}, AGENT_SESSION_SWEEP_JOB);
    this.infrastructureJobs.delete(AGENT_SESSION_SWEEP_JOB);
    const sweep = this.agentSessionSweep;
    if (!sweep) {
      return;
    }
    // 멈추거나 정리를 거두거나 바꾸면, 또는 잡 시간 한도의 절반을 쓰면 다음 묶음을 돌지 않는다. 남은 세션은 다음 실행이 맡는다
    const job = async () => {
      const startedAt = Date.now();
      const stop = () => !this.isRunning || this.agentSessionSweep !== sweep || Date.now() - startedAt > this.config.jobTimeout / 2;
      return { abandoned_sessions: await sweep(stop) };
    };
    if (this.pausedJobs.has(AGENT_SESSION_SWEEP_JOB)) {
      this.infrastructureJobs.set(AGENT_SESSION_SWEEP_JOB, { interval: AGENT_SESSION_SWEEP_INTERVAL_MS, job, priority: 3 });
      return;
    }
    this.scheduleInfrastructureJob(AGENT_SESSION_SWEEP_JOB, AGENT_SESSION_SWEEP_INTERVAL_MS, job, 3);
  }

  /**
   * 하루 안에 잰 통계가 있으면 그 하루가 찰 때까지 미룬다. 그 뒤 마이그레이션이 적용됐으면 미루지 않는다.
   * 색인을 지우거나 새로 만들면 그 색인의 통계 행이 없어지기 때문이다 (#1971).
   */
  private queryPlannerStatsFirstRunDelayMs(db: Database.Database): number {
    const ctx = buildBatchSchedulerRecurringScheduleContextFromSource(this.getRecurringContextSource());
    return firstRunDelayMs(
      {
        log: ctx.log,
        lastCompletedRunAt: jobName => {
          const last = ctx.lastCompletedRunAt(jobName);
          return last && !schemaChangedSince(db, last) ? last : null;
        }
      },
      'query_planner_stats',
      QUERY_PLANNER_STATS_INTERVAL_MS,
      QUERY_PLANNER_STATS_MIN_FIRST_RUN_DELAY_MS
    );
  }

  async stop(): Promise<void> {
    if (!this.isRunning) {
      return;
    }

    await stopBatchScheduler({
      intervals: this.intervals,
      jobQueue: this.jobQueue,
      startTime: this.startTime,
      log: this.log.bind(this),
      writeDiagnosticsEvent: e => this.writeDiagnosticsEvent(e),
      waitForRunningJobs: () => this.waitForRunningJobs(),
      clearJobProcessorInterval: () => clearBatchSchedulerJobProcessorInterval(this.jobProcessorState),
      setIsRunning: isRunning => { this.isRunning = isRunning; }
    });
  }

  public addJob(name: string, job: () => Promise<unknown>, priority: number = 10, retryCount: number = 0): boolean {
    return addBatchSchedulerJob(
      this.jobExecutionCoordinator,
      this.jobProcessorState,
      name,
      job,
      priority,
      retryCount
    );
  }

  private scheduleJob(
    name: string,
    interval: number,
    job: () => Promise<unknown>,
    priority: number,
    options?: ScheduleBatchJobOptions
  ): void {
    scheduleBatchSchedulerJob(
      this.getRecurringState(),
      this.jobQueue,
      this.log.bind(this),
      name,
      interval,
      job,
      priority,
      options
    );
  }

  private startJobProcessor(): void {
    startBatchSchedulerJobProcessor(this.jobExecutionCoordinator, this.jobProcessorState);
  }

  private async waitForRunningJobs(): Promise<void> {
    await waitForBatchSchedulerJobs(this.getRecurringState(), this.jobQueue, this.log.bind(this));
  }

  private async writeDiagnosticsEvent(event: Record<string, unknown>): Promise<void> {
    await writeBatchSchedulerDiagnostics(this.diagnosticsLogger, event);
  }

  private async emitMemoryReviewCandidatesRunRecord(result: BatchJobResult): Promise<void> {
    await emitBatchSchedulerMemoryReviewCandidatesRunRecord(
      {
        diagnosticsLogger: this.diagnosticsLogger,
        log: this.log.bind(this),
        writeDiagnosticsEvent: e => this.writeDiagnosticsEvent(e)
      },
      result
    );
  }

  private getJobRunners() {
    return createBatchSchedulerJobRunnerCallbacks(this.getContextSource());
  }

  private async runMemoryCleanup(): Promise<BatchJobResult> {
    return this.getJobRunners().runMemoryCleanup();
  }

  private async runMemoryReviewCandidatesJob(): Promise<BatchJobResult> {
    return this.getJobRunners().runMemoryReviewCandidatesJob();
  }

  private async runMonitoring(): Promise<BatchJobResult> {
    return this.getJobRunners().runMonitoring();
  }

  private async runHealthCheck(): Promise<BatchJobResult> {
    return this.getJobRunners().runHealthCheck();
  }

  private async runMetaMemoryIntrospection(): Promise<BatchJobResult> {
    return this.getJobRunners().runMetaMemoryIntrospection();
  }

  private async runQualityMeasurementBatch(): Promise<BatchJobResult> {
    return this.getJobRunners().runQualityMeasurementBatch();
  }

  private async runLogRotation(): Promise<BatchJobResult> {
    return this.getJobRunners().runLogRotation();
  }

  private async runSleepConsolidationBatch(): Promise<BatchJobResult> {
    return this.getJobRunners().runSleepConsolidationBatch();
  }

  private async runTelemetryCleanupBatch(): Promise<BatchJobResult> {
    return this.getJobRunners().runTelemetryCleanupBatch();
  }

  private async runForgettingEventCleanupBatch(): Promise<BatchJobResult> {
    return this.getJobRunners().runForgettingEventCleanupBatch();
  }

  private async runJobRunCleanupBatch(): Promise<BatchJobResult> {
    return this.getJobRunners().runJobRunCleanupBatch();
  }

  private async runAnchorAutoRefresh(): Promise<BatchJobResult> {
    return this.getJobRunners().runAnchorAutoRefresh();
  }

  private async runEmbeddingReconciliation(): Promise<BatchJobResult> {
    return this.getJobRunners().runEmbeddingReconciliation();
  }

  private async runSupersedeCandidateScan(): Promise<BatchJobResult> {
    return this.getJobRunners().runSupersedeCandidateScan();
  }

  private async runRejectionGateDriftCheck(): Promise<BatchJobResult> {
    return this.getJobRunners().runRejectionGateDriftCheck();
  }

  private log(message: string, data?: unknown, level: 'info' | 'warn' | 'error' = 'info'): void {
    logBatchScheduler(this.getServiceState(), message, data, level);
  }

  isManualRunnable(name: string): boolean {
    return isRegisteredManualBatchJobType(name) || this.infrastructureJobs.has(name);
  }

  async runJob(jobType: string): Promise<BatchJobResult> {
    const result = await this.runJobLocked(jobType);
    // #1753: 수동 실행도 예약 실행과 같이 오류 수를 세고, 성공하면 0 으로 되돌린다
    if (result.success) {
      this.retryManager.resetErrorCount(jobType);
    } else {
      this.retryManager.incrementErrorCount(jobType);
    }
    return result;
  }

  private async runJobLocked(jobType: string): Promise<BatchJobResult> {
    // Issue #834 SC-003: sync check+mark before await — blocks overlapping manual runs.
    if (this.jobQueue.isRunning(jobType)) {
      throw new BatchJobAlreadyRunningError(jobType);
    }
    this.jobQueue.markRunning(jobType);
    try {
      const infraEntry = this.infrastructureJobs.get(jobType);
      if (infraEntry) {
        const startTime = new Date();
        try {
          const resolved = await infraEntry.job();
          const endTime = new Date();
          const duration = endTime.getTime() - startTime.getTime();

          let success = true;
          let processed = 1;
          let errors: string[] = [];
          if (
            resolved !== null &&
            typeof resolved === 'object' &&
            'success' in resolved &&
            (resolved as { success: unknown }).success === false
          ) {
            success = false;
            processed = 0;
            const maybeErrors = (resolved as { errors?: unknown }).errors;
            if (Array.isArray(maybeErrors)) {
              errors = maybeErrors.filter((entry): entry is string => typeof entry === 'string');
            }
          }

          const result: BatchJobResult = {
            jobType,
            startTime,
            endTime,
            duration,
            success,
            processed,
            errors,
            warnings: [],
          };

          this.lastExecution.set(jobType, new Date());
          this.totalExecutions.set(jobType, (this.totalExecutions.get(jobType) || 0) + 1);

          return result;
        } catch (error) {
          const endTime = new Date();
          const duration = endTime.getTime() - startTime.getTime();
          const message = error instanceof Error ? error.message : String(error);
          const result: BatchJobResult = {
            jobType,
            startTime,
            endTime,
            duration,
            success: false,
            processed: 0,
            errors: [message],
            warnings: [],
          };

          this.lastExecution.set(jobType, new Date());
          this.totalExecutions.set(jobType, (this.totalExecutions.get(jobType) || 0) + 1);

          return result;
        }
      }

      if (!isRegisteredManualBatchJobType(jobType)) {
        throw new Error('unknown_job');
      }

      return await runBatchSchedulerJob(
        jobType,
        this.getContextSource(),
        this.lastExecution,
        this.totalExecutions,
        this.lastJobRunMeta
      );
    } finally {
      this.jobQueue.markCompleted(jobType);
    }
  }

  private getContextSource() {
    return getBatchSchedulerContextSource(
      this.getServiceState(),
      this.log.bind(this),
      this.emitMemoryReviewCandidatesRunRecord.bind(this)
    );
  }

  getStatus(): SchedulerStatus {
    return getBatchSchedulerStatus(this.getStatusState(), this.retryManager);
  }

  updateConfig(newConfig: Partial<BatchJobConfig>): void {
    this.config = updateBatchSchedulerConfig(this.config, newConfig, this.log.bind(this));
  }

  stopJob(jobName: string): boolean {
    return stopBatchSchedulerJob(this.intervals, this.log.bind(this), jobName);
  }

  /** Issue #834: pause schedule (stop interval + paused set). In-flight not killed. */
  pauseJob(jobName: string): { ok: boolean; reason?: string } {
    if (this.infrastructureJobs.has(jobName)) {
      stopBatchSchedulerJob(this.intervals, this.log.bind(this), jobName);
      this.pausedJobs.add(jobName);
      this.log(`Paused job: ${jobName}`);
      return { ok: true };
    }
    return pauseBatchSchedulerJob(this.intervals, this.pausedJobs, this.log.bind(this), jobName);
  }

  /** Issue #834: resume schedule via expanded restart registry. */
  resumeJob(jobName: string): { ok: boolean; reason?: string } {
    const infraEntry = this.infrastructureJobs.get(jobName);
    if (infraEntry) {
      stopBatchSchedulerJob(this.intervals, () => {}, jobName);
      this.scheduleJob(jobName, infraEntry.interval, infraEntry.job, infraEntry.priority);
      this.pausedJobs.delete(jobName);
      this.log(`Resumed job: ${jobName}`);
      return { ok: true };
    }
    return resumeBatchSchedulerJob(
      this.getServiceState(),
      this.getRecurringState(),
      this.getJobRunnerCallbacks(),
      this.log.bind(this),
      this.emitMemoryReviewCandidatesRunRecord.bind(this),
      this.pausedJobs,
      jobName
    );
  }

  isJobPaused(jobName: string): boolean {
    return this.pausedJobs.has(jobName);
  }

  /**
   * 기동 직후 모델 이주 반복을 띄운다 (#1729). 같은 DB 의 주인 프로세스 하나만 불러야 한다.
   * 서버 진입점이 HTTP 서버를 띄운 뒤 부른다(stdio 는 sidecar 잠금을 얻었을 때만 HTTP 를 띄운다).
   * 모델 드리프트가 없거나, BATCH_SCHEDULER_ENABLED=false 이거나, embedding_reconciliation 이 일시정지되면 돌지 않는다.
   * 임베딩이 없는 기억만 남은 경우는 정기 실행이 맡는다.
   *
   * 반복이 잡을 쥔 동안 큐의 정기 embedding_reconciliation(우선순위 8)은 tick 마다 꺼내졌다 다시 들어가
   * 우선순위 9 잡의 기동 실행이 이주가 끝날 때까지 밀린다. 이주 한 번(한 시간 남짓)만의 일이라 그대로 둔다.
   */
  startModelMigration(): void {
    const canRun = () =>
      this.isRunning && mementoConfig.batchSchedulerEnabled && !this.isJobPaused('embedding_reconciliation');
    if (!canRun() || this.modelMigration || !this.db) return;
    if (countModelDrift(this.db, resolveTargetProvider()).drifted === 0) return;
    this.modelMigration = runModelMigrationLoop({
      runOnce: () => this.runReconciliationWhenFree(canRun),
      shouldContinue: canRun,
    })
      .then(summary => this.log('모델 이주 반복 종료', summary))
      .catch(error => {
        const reason = error instanceof BatchJobAlreadyRunningError
          ? 'embedding_reconciliation 이 이미 실행 중'
          : error instanceof Error ? error.message : String(error);
        this.log('모델 이주 반복 중단', { reason }, 'warn');
      })
      .finally(() => {
        this.modelMigration = null;
      });
  }

  isModelMigrationRunning(): boolean {
    return this.modelMigration !== null;
  }

  /**
   * 기동 때 큐의 정기 실행이 먼저 잡을 쥐면 버리지 않고 풀릴 때까지 기다렸다 다시 시작한다.
   * 버리면 이주가 하루 1,000건 정기 실행으로 떨어진다. 잡 제한 시간이 지나면 포기한다.
   */
  private async runReconciliationWhenFree(canRun: () => boolean): Promise<BatchJobResult> {
    const giveUpAt = Date.now() + this.config.jobTimeout;
    for (;;) {
      try {
        return await this.runJob('embedding_reconciliation');
      } catch (error) {
        if (!(error instanceof BatchJobAlreadyRunningError) || Date.now() >= giveUpAt || !canRun()) throw error;
        await new Promise(resolve => setTimeout(resolve, BatchScheduler.MODEL_MIGRATION_RETRY_MS));
      }
    }
  }

  getPausedJobNames(): string[] {
    return Array.from(this.pausedJobs);
  }

  restartJob(jobName: string): boolean {
    // #1753: 운영자가 멈춘 잡은 설정 재적용이 다시 예약하지 않는다. 다시 켜려면 resumeJob.
    if (this.pausedJobs.has(jobName)) {
      this.log(`restartJob(${jobName}): paused, not rescheduled`, undefined, 'warn');
      return false;
    }
    return restartBatchSchedulerJob(
      this.getServiceState(),
      this.getRecurringState(),
      this.getJobRunnerCallbacks(),
      this.log.bind(this),
      this.emitMemoryReviewCandidatesRunRecord.bind(this),
      jobName
    );
  }

  private async checkSchedulerHealth(): Promise<void> {
    await checkBatchSchedulerSchedulerHealth(
      this.db,
      this.healthChecker,
      this.jobQueue,
      this.config.maxConcurrentJobs,
      this.log.bind(this)
    );
  }

  getDetailedStats() {
    return getBatchSchedulerDetailedStatsReport(this.getStatusState(), this.retryManager, this.jobQueue);
  }

  /** Queue snapshot: running job names (copy). */
  getRunningNames(): string[] {
    return this.jobQueue.getRunningNames();
  }

  /** Queue snapshot: queued job names (copy). */
  getQueuedNames(): string[] {
    return this.jobQueue.getQueuedNames();
  }

  isJobQueued(name: string): boolean {
    return isBatchSchedulerJobQueued(this.jobQueue, name);
  }

  isJobRunning(name: string): boolean {
    return isBatchSchedulerJobRunning(this.jobQueue, name);
  }

  setIntrospectionScanCache(cache: IntrospectionScanCache | null): void {
    this.introspectionScanCache = cache;
  }

  setSleepConsolidationService(service: SleepConsolidationService | null): void {
    this.sleepConsolidationService = service;
    this.sleepConsolidationBatchJob = null;
  }

  setTelemetryCleanupRepository(repository: TelemetryRepository | null): void {
    this.telemetryCleanupRepository = repository;
    this.telemetryCleanupBatchJob = null;
  }

  setDiagnosticsLogger(logger: Pick<RuntimeDiagnosticsLogger, 'writeEvent'> | undefined): void {
    this.diagnosticsLogger = logger;
  }

  setAnchorManager(anchorManager: AnchorManager | null): void {
    this.anchorManager = anchorManager;
  }

  /** 에이전트 세션을 받는 HTTP 서버가 만료 세션 정리를 맡긴다. 서버를 다시 띄우면 새 것으로 바뀐다. */
  setAgentSessionSweep(sweep: AgentSessionSweep | null): void {
    this.agentSessionSweep = sweep;
    if (this.isRunning) {
      this.scheduleAgentSessionSweep();
    } else {
      this.infrastructureJobs.delete(AGENT_SESSION_SWEEP_JOB);
    }
  }

  setDatabaseMaintenance(
    walCheckpointScheduler: Pick<WalCheckpointScheduler, 'checkpointNow'> | null,
    databaseLockMonitor: Pick<DatabaseLockMonitor, 'probe'> | null
  ): void {
    this.walCheckpointScheduler = walCheckpointScheduler;
    this.databaseLockMonitor = databaseLockMonitor;
  }

  getLastJobRunMeta(
    name: string
  ): { at: Date; success: boolean; durationMs: number } | undefined {
    return getBatchSchedulerLastJobRunMeta(this.lastJobRunMeta, name);
  }
}

// Singleton helpers live here (not implemented in batch-scheduler-singleton) to avoid
// runtime cycle: singleton → BatchScheduler class ← re-export singleton.
let schedulerInstance: BatchScheduler | null = null;

export function getBatchScheduler(): BatchScheduler {
  if (!schedulerInstance) {
    schedulerInstance = new BatchScheduler();
  }
  return schedulerInstance;
}

export function resetBatchScheduler(): void {
  schedulerInstance = null;
}
