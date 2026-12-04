/**
 * BatchScheduler 공개 설정·결과 타입 (순환 의존 방지용 분리).
 */

export interface BatchJobConfig {
  cleanupInterval: number;
  monitoringInterval: number;
  healthCheckInterval: number;
  walCheckpointInterval: number;
  lockMonitorInterval: number;
  reflexionCleanupInterval: number;
  reflexionHealthCheckInterval: number;
  logRotationInterval: number;
  qualityMeasurementInterval: number;
  qualityMeasurementHour?: number;
  metaMemoryIntrospectionInterval: number;
  sleepConsolidationInterval: number;
  telemetryCleanupInterval: number;
  /** Issue #810: memory_forgetting_event audit log retention */
  forgettingEventCleanupInterval: number;
  /** Issue #833: durable job_run history retention */
  jobRunCleanupInterval: number;
  /** Issue #243: refresh memory_review_candidate pending rows from selection */
  memoryReviewCandidatesInterval: number;
  /**
   * When false, do not register the periodic `memory_review_candidates` interval (GitHub #299).
   * Manual/HTTP `runJob('memory_review_candidates')` and `/admin/batch/run` still work.
   */
  memoryReviewCandidatesSchedulerEnabled: boolean;
  /** Interval (ms) for the periodic anchor auto-refresh batch job. */
  anchorAutoRefreshInterval: number;
  /** When false, skip registering the anchor auto-refresh periodic schedule. */
  anchorAutoRefreshEnabled: boolean;
  /** Interval (ms) for repairing missing or stale memory embeddings. */
  embeddingReconciliationInterval: number;
  /** Issue #1548: supersede 후보 판정 배치. 기본 off — LLM 을 호출하므로 명시적으로 켠다. */
  supersedeCandidateScanEnabled: boolean;
  supersedeCandidateScanInterval: number;
  /** #1957: 하루 비용 상한(USD). 스캔 주기와 같은 때(기동)에 한 번 읽는다. null 이면 하루 한 번 SUPERSEDE_CANDIDATE_SCAN_MAX_PAIRS 쌍(옛 동작). */
  supersedeDailyBudgetUsd: number | null;
  /** Issue #1681: 기각 게이트 드리프트 점검 주기. LLM 호출이 없어 켜고 끄는 플래그가 없다. */
  rejectionGateDriftCheckInterval: number;

  maxBatchSize: number;
  enableLogging: boolean;
  enableNotifications: boolean;
  enableMetrics: boolean;

  maxConcurrentJobs: number;
  jobTimeout: number;
  retryAttempts: number;
  retryDelay: number;
}

export interface BatchJobResult {
  jobType: string;
  startTime: Date;
  endTime: Date;
  duration: number;
  success: boolean;
  processed: number;
  errors: string[];
  warnings: string[];
  /** 작업별 메타데이터(구조는 jobType마다 다름; 소비 시 좁힘) */
  details?: unknown;
  retryCount?: number;
}

/** Issue #834: dual-run guard for manual Run now / POST /admin/batch/run. */
export class BatchJobAlreadyRunningError extends Error {
  override readonly name = 'BatchJobAlreadyRunningError';

  constructor(readonly jobType: string) {
    super('job already running');
  }
}

export interface SchedulerStatus {
  isRunning: boolean;
  activeJobs: string[];
  lastExecution: Map<string, Date>;
  totalExecutions: Map<string, number>;
  errorCount: Map<string, number>;
  uptime: number;
  config: BatchJobConfig;
}
