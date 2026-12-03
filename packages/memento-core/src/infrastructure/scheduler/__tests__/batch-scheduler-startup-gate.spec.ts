import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scheduleBatchJob } from '../batch-scheduler/batch-scheduler-interval.js';
import {
  scheduleSupersedeCandidateScan,
  type BatchRecurringScheduleContext,
} from '../batch-scheduler/batch-recurring-schedules.js';
import { JobRunRepository } from '../repositories/job-run-repository.js';

const INTERVAL = 86_400_000;
const COMPLETED_SCAN = JSON.stringify({ status: 'completed', judged: 5, failed: 0 });

function createJobRunDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE job_run (
    id TEXT PRIMARY KEY, job_name TEXT NOT NULL, trigger TEXT NOT NULL, started_at TEXT NOT NULL,
    ended_at TEXT NOT NULL, success INTEGER NOT NULL, duration_ms INTEGER NOT NULL,
    processed INTEGER, error_count INTEGER, details_json TEXT
  )`);
  return db;
}

describe('재기동 때 간격이 안 지난 스캔은 건너뛴다 (#1944)', () => {
  const repository = new JobRunRepository();
  let db: Database.Database;
  let intervals: Map<string, ReturnType<typeof setInterval>>;
  let enqueued: string[];

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-12-03T00:00:00Z') });
    db = createJobRunDb();
    intervals = new Map();
    enqueued = [];
  });

  afterEach(() => {
    for (const id of intervals.values()) {
      clearInterval(id);
    }
    db.close();
    vi.useRealTimers();
  });

  /** 서버 한 번 기동: 스캔 잡을 등록하고, 큐에 들어간 잡은 실행해 job_run 에 성공을 남긴다. */
  function boot(): void {
    const coordinator = {
      addJobToQueue: (name: string) => {
        enqueued.push(name);
        const at = new Date().toISOString();
        repository.append(db, { job_name: name, trigger: 'schedule', started_at: at, ended_at: at, success: true, duration_ms: 1, details_json: COMPLETED_SCAN });
        return true;
      },
    };
    const ctx = {
      config: { supersedeCandidateScanInterval: INTERVAL },
      log: vi.fn(),
      lastCompletedRunAt: (jobName: string) => {
        const startedAt = repository.lastCompletedStartedAt(db, jobName);
        return startedAt ? new Date(startedAt) : null;
      },
      scheduleJob: (name, interval, job, priority, options) =>
        scheduleBatchJob(
          { jobExecutionCoordinator: coordinator, intervals, jobQueue: undefined, log: vi.fn() } as never,
          name,
          interval,
          job,
          priority,
          options,
        ),
      runSupersedeCandidateScan: vi.fn(),
    } as unknown as BatchRecurringScheduleContext;
    for (const id of intervals.values()) {
      clearInterval(id);
    }
    scheduleSupersedeCandidateScan(ctx);
  }

  it('간격 안에서 세 번 재기동해도 스캔은 처음 한 번만 돈다', () => {
    boot();
    vi.advanceTimersByTime(3_600_000);
    boot();
    vi.advanceTimersByTime(3_600_000);
    boot();
    vi.advanceTimersByTime(3_600_000);
    boot();

    expect(enqueued).toEqual(['supersede_candidate_scan']);
  });

  it('간격이 지난 뒤 재기동하면 다시 돌고, 재기동 없이도 interval 마다 돈다', () => {
    boot();
    vi.advanceTimersByTime(INTERVAL);
    expect(enqueued).toHaveLength(2);

    vi.advanceTimersByTime(INTERVAL);
    expect(enqueued).toHaveLength(3);
  });

  it('23시간 전 성공이면 재기동 뒤 약 1시간 뒤에 실행하고 그 다음은 24시간 뒤다', () => {
    const at = new Date(Date.now() - 23 * 3_600_000).toISOString();
    repository.append(db, { job_name: 'supersede_candidate_scan', trigger: 'schedule', started_at: at, ended_at: at, success: true, duration_ms: 1, details_json: COMPLETED_SCAN });

    boot();
    expect(enqueued).toEqual([]);
    vi.advanceTimersByTime(3_600_000 - 1);
    expect(enqueued).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(enqueued).toEqual(['supersede_candidate_scan']);
    vi.advanceTimersByTime(INTERVAL);
    expect(enqueued).toHaveLength(2);
  });

  it('실패한 실행은 성공으로 치지 않아 재기동하면 다시 돈다', () => {
    const at = new Date().toISOString();
    repository.append(db, { job_name: 'supersede_candidate_scan', trigger: 'schedule', started_at: at, ended_at: at, success: false, duration_ms: 1 });

    boot();

    expect(enqueued).toEqual(['supersede_candidate_scan']);
  });
});

describe('실제로 끝난 실행만 건너뛰기 근거가 된다 (#1944)', () => {
  const repository = new JobRunRepository();
  const at = '2026-12-03T00:00:00.000Z';
  const record = (db: Database.Database, jobName: string, details: unknown, success = true) =>
    repository.append(db, {
      job_name: jobName,
      trigger: 'schedule',
      started_at: at,
      ended_at: at,
      success,
      duration_ms: 1,
      details_json: details === undefined ? null : JSON.stringify(details),
    });
  const lastFor = (jobName: string, details: unknown, success = true) => {
    const db = createJobRunDb();
    record(db, jobName, details, success);
    const last = repository.lastCompletedStartedAt(db, jobName);
    db.close();
    return last;
  };

  it('판정이 밀린 스캔(429), 모델 미설정, 꺼진 채 수동 실행, 쌍 실패가 있던 스캔은 성공으로 남아도 근거가 아니다', () => {
    expect(lastFor('supersede_candidate_scan', { status: 'deferred', judged: 3 })).toBeNull();
    expect(lastFor('supersede_candidate_scan', { status: 'not_configured' })).toBeNull();
    expect(lastFor('supersede_candidate_scan', { status: 'skipped', reason: 'SUPERSEDE_CANDIDATE_SCAN_ENABLED=false' })).toBeNull();
    expect(lastFor('supersede_candidate_scan', { status: 'completed', failed: 2 })).toBeNull();
    expect(lastFor('supersede_candidate_scan', undefined)).toBeNull();
    expect(lastFor('supersede_candidate_scan', { status: 'completed', failed: 0 }, false)).toBeNull();
  });

  it('끝까지 판정한 스캔은 근거가 된다', () => {
    expect(lastFor('supersede_candidate_scan', { status: 'completed', failed: 0 })).toBe(at);
    expect(lastFor('supersede_candidate_scan', { status: 'completed', judged: 0, failed: 0 })).toBe(at);
  });

  it('스캔 예외로 판정 없이 끝나고 자동 적용만 한 실행(status 없음)은 근거가 아니다', () => {
    expect(lastFor('supersede_candidate_scan', { runId: 'r', autoApply: { applied: 3 } })).toBeNull();
  });

  it('수면 정리는 모델 드리프트로 건너뛰었거나 한도로 군집을 미룬 실행이 근거가 아니다', () => {
    expect(lastFor('sleep_consolidation_batch', { clustersFound: 4, clustersProcessed: 4, deferred_count: 0 })).toBe(at);
    expect(lastFor('sleep_consolidation_batch', { clustersFound: 4, deferred_count: 2 })).toBeNull();
    expect(lastFor('sleep_consolidation_batch', { skipped: 'model_drift', drifted: 9, active: 10 })).toBeNull();
    expect(lastFor('sleep_consolidation_batch', { clustersFound: 0, judgeDeferredClusters: 3 })).toBeNull();
    expect(lastFor('sleep_consolidation_batch', { clustersFound: 0, skippedDueToConcurrentRun: true })).toBeNull();
    expect(lastFor('sleep_consolidation_batch', { clustersFound: 0, judgeDeferredClusters: 0 })).toBe(at);
    expect(lastFor('sleep_consolidation_batch', undefined)).toBeNull();
  });

  it('군집 오류(error_count)가 있던 수면 정리는 근거가 아니다', () => {
    const db = createJobRunDb();
    repository.append(db, { job_name: 'sleep_consolidation_batch', trigger: 'schedule', started_at: at, ended_at: at, success: true, duration_ms: 1, error_count: 2, details_json: JSON.stringify({ clustersFound: 4 }) });
    expect(repository.lastCompletedStartedAt(db, 'sleep_consolidation_batch')).toBeNull();
    db.close();
  });

  it('프로토타입 키 같은 잡 이름은 조건 없이 success 만 본다', () => {
    const db = createJobRunDb();
    expect(repository.lastCompletedStartedAt(db, 'constructor')).toBeNull();
    db.close();
  });

  it('조건이 등록되지 않은 잡은 success 만 본다', () => {
    expect(lastFor('cleanup', undefined)).toBe(at);
    expect(lastFor('cleanup', undefined, false)).toBeNull();
  });
});

describe('scheduleBatchJob firstRunDelayMs', () => {
  const setup = () => {
    vi.useFakeTimers();
    const addJobToQueue = vi.fn();
    const intervals = new Map<string, ReturnType<typeof setInterval>>();
    const deps = { jobExecutionCoordinator: { addJobToQueue }, intervals, jobQueue: undefined, log: vi.fn() } as never;
    return { addJobToQueue, intervals, deps };
  };
  afterEach(() => vi.useRealTimers());

  it('지연이 있으면 등록 때 큐가 비고, 지연 뒤 첫 실행이 들어간 다음 interval 로 이어진다', () => {
    const { addJobToQueue, intervals, deps } = setup();

    scheduleBatchJob(deps, 'j', 1000, async () => undefined, 5, { firstRunDelayMs: 400 });
    expect(addJobToQueue).not.toHaveBeenCalled();
    vi.advanceTimersByTime(399);
    expect(addJobToQueue).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(addJobToQueue).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(addJobToQueue).toHaveBeenCalledTimes(2);

    clearInterval(intervals.get('j'));
  });

  it('대기 중에도 intervals 맵의 타이머를 지우면 첫 실행이 일어나지 않는다(stopJob, restartJob)', () => {
    const { addJobToQueue, intervals, deps } = setup();

    scheduleBatchJob(deps, 'j', 1000, async () => undefined, 5, { firstRunDelayMs: 400 });
    clearInterval(intervals.get('j'));
    vi.advanceTimersByTime(5000);

    expect(addJobToQueue).not.toHaveBeenCalled();
  });
});
