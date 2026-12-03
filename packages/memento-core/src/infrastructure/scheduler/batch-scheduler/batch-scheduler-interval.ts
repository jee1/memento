import type { BatchJobExecutionCoordinator } from './batch-job-execution-coordinator.js';
import type { JobQueue } from '../job-queue.js';
import type { BatchSchedulerLogMethod } from '../handlers/batch-scheduler-run-context.js';

interface BatchSchedulerIntervalDeps {
  jobExecutionCoordinator: BatchJobExecutionCoordinator;
  intervals: Map<string, ReturnType<typeof setInterval>>;
  jobQueue: JobQueue;
  log: BatchSchedulerLogMethod;
}

/**
 * 작업 스케줄링
 * 시작 시 maxConcurrentJobs를 보장하기 위해 무조건 큐를 통해 실행
 */
export interface ScheduleBatchJobOptions {
  /**
   * 0 보다 크면 등록 직후 돌리지 않고 이 밀리초 뒤에 첫 실행을 큐에 넣은 다음 interval 로 이어 간다 (#1944).
   * 없거나 0 이하면 등록 직후 바로 돈다. 대기 중 타이머도 intervals 맵에 있어 stopJob, restartJob 이 지운다.
   */
  firstRunDelayMs?: number;
}

export function scheduleBatchJob(
  deps: BatchSchedulerIntervalDeps,
  name: string,
  interval: number,
  job: () => Promise<unknown>,
  priority: number,
  options: ScheduleBatchJobOptions = {}
): void {
  const wrappedJob = async () => {
    deps.jobExecutionCoordinator.addJobToQueue(name, job, priority, 0);
  };

  const delay = options.firstRunDelayMs ?? 0;
  if (delay > 0) {
    const timeoutId = setTimeout(() => {
      wrappedJob();
      deps.intervals.set(name, setInterval(wrappedJob, interval));
    }, delay);
    deps.intervals.set(name, timeoutId);
    return;
  }

  deps.jobExecutionCoordinator.addJobToQueue(name, job, priority, 0);
  deps.intervals.set(name, setInterval(wrappedJob, interval));
}

/**
 * 실행 중인 작업 완료 대기
 */
export async function waitForRunningBatchJobs(deps: BatchSchedulerIntervalDeps): Promise<void> {
  const maxWaitTime = 30000;
  const startTime = Date.now();

  while (deps.jobQueue.runningCount > 0 && (Date.now() - startTime) < maxWaitTime) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }

  if (deps.jobQueue.runningCount > 0) {
    deps.log(`Warning: ${deps.jobQueue.runningCount} jobs still running after timeout`, { level: 'warn' });
  }
}
