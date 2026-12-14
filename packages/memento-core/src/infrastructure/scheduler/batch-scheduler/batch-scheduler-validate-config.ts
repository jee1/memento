import { capTimerMs } from '../../../shared/utils/timer-delay.js';
import type { BatchJobConfig } from './batch-scheduler-types.js';

/** 타이머에 들어가는 설정 값(*Interval, jobTimeout, retryDelay)을 상한으로 맞춘다 (#2005). */
export function capBatchTimerConfig(config: BatchJobConfig): BatchJobConfig {
  const capped: Record<string, unknown> = { ...config };
  for (const [key, value] of Object.entries(capped)) {
    if (typeof value === 'number' && /Interval$|^jobTimeout$|^retryDelay$/.test(key)) {
      capped[key] = capTimerMs(value, key);
    }
  }
  return capped as unknown as BatchJobConfig;
}

/**
 * `BatchScheduler` 생성·갱신 시 설정 일관성 검증.
 */
export function validateBatchJobConfig(config: BatchJobConfig): void {
  for (const [name, value] of [
    ['walCheckpointInterval', config.walCheckpointInterval],
    ['lockMonitorInterval', config.lockMonitorInterval],
    ['reflexionCleanupInterval', config.reflexionCleanupInterval],
    ['reflexionHealthCheckInterval', config.reflexionHealthCheckInterval],
  ] as const) {
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`${name} must be a positive finite number`);
    }
  }

  if (config.cleanupInterval < 60000) {
    throw new Error('cleanupInterval must be at least 1 minute');
  }
  if (config.monitoringInterval < 10000) {
    throw new Error('monitoringInterval must be at least 10 seconds');
  }
  if (config.healthCheckInterval < 10000) {
    throw new Error('healthCheckInterval must be at least 10 seconds');
  }
  if (config.maxBatchSize < 1) {
    throw new Error('maxBatchSize must be at least 1');
  }
  if (config.maxConcurrentJobs < 1) {
    throw new Error('maxConcurrentJobs must be at least 1');
  }
  if (config.jobTimeout < 1000) {
    throw new Error('jobTimeout must be at least 1 second');
  }
  if (config.metaMemoryIntrospectionInterval < 60000) {
    throw new Error('metaMemoryIntrospectionInterval must be at least 1 minute');
  }
  if (config.sleepConsolidationInterval < 60000) {
    throw new Error('sleepConsolidationInterval must be at least 1 minute');
  }
  if (config.telemetryCleanupInterval < 60000) {
    throw new Error('telemetryCleanupInterval must be at least 1 minute');
  }
  if (config.forgettingEventCleanupInterval < 60000) {
    throw new Error('forgettingEventCleanupInterval must be at least 1 minute');
  }
  if (config.jobRunCleanupInterval < 60000) {
    throw new Error('jobRunCleanupInterval must be at least 1 minute');
  }
  if (config.memoryReviewCandidatesInterval < 60000) {
    throw new Error('memoryReviewCandidatesInterval must be at least 1 minute');
  }
}
