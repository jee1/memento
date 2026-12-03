import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scheduleBatchJob } from '../batch-scheduler/batch-scheduler-interval.js';
import {
  scheduleSupersedeCandidateScan,
  type BatchRecurringScheduleContext,
} from '../batch-scheduler/batch-recurring-schedules.js';
import { JobRunRepository } from '../repositories/job-run-repository.js';

const INTERVAL = 86_400_000;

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
        repository.append(db, { job_name: name, trigger: 'schedule', started_at: at, ended_at: at, success: true, duration_ms: 1 });
        return true;
      },
    };
    const ctx = {
      config: { supersedeCandidateScanInterval: INTERVAL },
      log: vi.fn(),
      lastSuccessfulRunAt: (jobName: string) => {
        const startedAt = repository.lastSuccessStartedAt(db, jobName);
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

  it('실패한 실행은 성공으로 치지 않아 재기동하면 다시 돈다', () => {
    const at = new Date().toISOString();
    repository.append(db, { job_name: 'supersede_candidate_scan', trigger: 'schedule', started_at: at, ended_at: at, success: false, duration_ms: 1 });

    boot();

    expect(enqueued).toEqual(['supersede_candidate_scan']);
  });
});

describe('scheduleBatchJob runAtStart', () => {
  it('false 면 등록 때 큐에 넣지 않고 interval 뒤 첫 실행만 큐에 넣는다', () => {
    vi.useFakeTimers();
    const addJobToQueue = vi.fn();
    const intervals = new Map<string, ReturnType<typeof setInterval>>();
    const deps = { jobExecutionCoordinator: { addJobToQueue }, intervals, jobQueue: undefined, log: vi.fn() } as never;

    scheduleBatchJob(deps, 'j', 1000, async () => undefined, 5, { runAtStart: false });
    expect(addJobToQueue).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(addJobToQueue).toHaveBeenCalledTimes(1);

    clearInterval(intervals.get('j'));
    vi.useRealTimers();
  });
});
