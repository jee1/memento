import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BatchScheduler } from '../../batch-scheduler/batch-scheduler.js';
import * as batchSchedulerFacade from '../../batch-scheduler.js';

describe('BatchScheduler infrastructure maintenance', () => {
  const schedulers: BatchScheduler[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(schedulers.map(scheduler => scheduler.stop()));
  });

  it('keeps the public facade limited to singleton access', () => {
    expect(Object.keys(batchSchedulerFacade).sort()).toEqual([
      'getBatchScheduler',
      'resetBatchScheduler'
    ]);
  });

  it('owns WAL, lock, and reflexion recurring jobs', async () => {
    vi.useFakeTimers();
    const db = new Database(':memory:');
    const walCheckpoint = vi.fn().mockResolvedValue({ success: true });
    const lockProbe = vi.fn().mockResolvedValue(undefined);
    const reflexionCleanup = vi.fn();
    const reflexionHealthProbe = vi.fn();
    const scheduler = new BatchScheduler({
      walCheckpointInterval: 60_000,
      lockMonitorInterval: 60_000,
      reflexionCleanupInterval: 60_000,
      reflexionHealthCheckInterval: 60_000,
      enableLogging: false
    });
    schedulers.push(scheduler);
    scheduler.setDatabaseMaintenance({ checkpointNow: walCheckpoint }, { probe: lockProbe });

    await scheduler.start(db, {
      getStatus: () => ({
        isRunning: true,
        activeWorkers: 0,
        queueSize: 0,
        processedCount: 0,
        failedCount: 0,
        restartCount: 0
      }),
      queueFailureEvent: vi.fn().mockResolvedValue(true),
      cleanupDuplicateWindow: reflexionCleanup,
      performHealthCheck: reflexionHealthProbe
    }, false);

    expect(scheduler.getStatus().activeJobs).toEqual(expect.arrayContaining([
      'wal_checkpoint',
      'lock_monitor',
      'reflexion_cleanup',
      'reflexion_healthcheck'
    ]));

    await vi.advanceTimersByTimeAsync(4_100);

    expect(walCheckpoint).toHaveBeenCalled();
    expect(lockProbe).toHaveBeenCalled();
    expect(reflexionCleanup).toHaveBeenCalled();
    expect(reflexionHealthProbe).toHaveBeenCalled();
    await scheduler.stop();
    db.close();
  });

  it('runs the agent session sweep every 15 minutes, keeps it paused, and replaces or drops it', async () => {
    vi.useFakeTimers();
    const db = new Database(':memory:');
    const scheduler = new BatchScheduler({ enableLogging: false });
    schedulers.push(scheduler);
    const first = vi.fn().mockResolvedValue(1);
    scheduler.setAgentSessionSweep(first);
    await scheduler.start(db, undefined, false);

    await vi.advanceTimersByTimeAsync(4_100);
    expect(first).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    expect(first).toHaveBeenCalledTimes(2);

    expect(scheduler.pauseJob('agent_session_sweep')).toEqual({ ok: true });
    const second = vi.fn().mockResolvedValue(0);
    scheduler.setAgentSessionSweep(second);
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    expect(second).not.toHaveBeenCalled();
    expect(scheduler.resumeJob('agent_session_sweep')).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(4_100);
    expect(second).toHaveBeenCalledTimes(1);
    expect(first).toHaveBeenCalledTimes(2);

    scheduler.setAgentSessionSweep(null);
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    expect(second).toHaveBeenCalledTimes(1);
    expect(scheduler.isManualRunnable('agent_session_sweep')).toBe(false);

    scheduler.setAgentSessionSweep(second);
    await scheduler.stop();
    scheduler.setAgentSessionSweep(null);
    expect(scheduler.isManualRunnable('agent_session_sweep')).toBe(false);
    db.close();
  });

  it('tells a running sweep to stop once it is withdrawn or the scheduler stops, and never runs it twice at once', async () => {
    const db = new Database(':memory:');
    const scheduler = new BatchScheduler({ enableLogging: false });
    schedulers.push(scheduler);
    const runs: Array<{ shouldStop: () => boolean; finish: () => void }> = [];
    const sweep = vi.fn((shouldStop: () => boolean) => new Promise<number>((resolve) => {
      runs.push({ shouldStop, finish: () => resolve(0) });
    }));
    scheduler.setAgentSessionSweep(sweep);
    await scheduler.start(db, undefined, false);

    const running = scheduler.runJob('agent_session_sweep');
    await expect(scheduler.runJob('agent_session_sweep')).rejects.toThrow('already running');
    expect(sweep).toHaveBeenCalledTimes(1);
    expect(runs[0]!.shouldStop()).toBe(false);
    scheduler.setAgentSessionSweep(null);
    expect(runs[0]!.shouldStop()).toBe(true);
    runs[0]!.finish();
    await running;

    scheduler.setAgentSessionSweep(sweep);
    const second = scheduler.runJob('agent_session_sweep');
    expect(runs[1]!.shouldStop()).toBe(false);
    const stopping = scheduler.stop();
    expect(runs[1]!.shouldStop()).toBe(true);
    runs[1]!.finish();
    await second;
    await stopping;
    db.close();
  });

  it('tells a sweep to stop after half of the job time limit so the next run picks up the rest', async () => {
    const db = new Database(':memory:');
    const scheduler = new BatchScheduler({ enableLogging: false, jobTimeout: 60_000 });
    schedulers.push(scheduler);
    let shouldStop: () => boolean = () => true;
    let finish: () => void = () => {};
    scheduler.setAgentSessionSweep((stop) => new Promise<number>((resolve) => { shouldStop = stop; finish = () => resolve(0); }));
    await scheduler.start(db, undefined, false);
    const now = vi.spyOn(Date, 'now');
    const startedAt = Date.now();
    now.mockReturnValue(startedAt);
    const running = scheduler.runJob('agent_session_sweep');
    expect(shouldStop()).toBe(false);
    now.mockReturnValue(startedAt + 29_000);
    expect(shouldStop()).toBe(false);
    now.mockReturnValue(startedAt + 31_000);
    expect(shouldStop()).toBe(true);
    now.mockRestore();
    finish();
    await running;
    await scheduler.stop();
    db.close();
  });

  function createStaleStatsDb(): Database.Database {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE item (project_id TEXT, type TEXT)');
    db.exec('CREATE INDEX idx_item_project_type ON item(project_id, type) WHERE project_id IS NOT NULL');
    const insert = db.prepare('INSERT INTO item VALUES (?, ?)');
    for (let i = 0; i < 40; i++) insert.run(i % 2 === 0 ? 'memento' : null, 'episodic');
    db.exec('ANALYZE');
    db.prepare("UPDATE sqlite_stat1 SET stat = '8 2 2' WHERE idx = 'idx_item_project_type'").run();
    db.exec('ANALYZE sqlite_schema');
    return db;
  }

  const projectIndexStat = (db: Database.Database) =>
    (db.prepare("SELECT stat FROM sqlite_stat1 WHERE idx = 'idx_item_project_type'").get() as { stat: string }).stat;

  it('query_planner_stats 는 기동 10분 뒤 이 연결에서 낡은 계획기 통계를 다시 잰다 (#1971)', async () => {
    vi.useFakeTimers();
    const db = createStaleStatsDb();
    const scheduler = new BatchScheduler({ enableLogging: false });
    schedulers.push(scheduler);

    await scheduler.start(db);
    await vi.advanceTimersByTimeAsync(4_100);
    expect(projectIndexStat(db)).toBe('8 2 2');

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(projectIndexStat(db)).toBe('20 20 20');
    await scheduler.stop();
    db.close();
  });

  it('배치 작업을 끈 프로세스는 query_planner_stats 를 올리지 않는다', async () => {
    vi.useFakeTimers();
    const db = createStaleStatsDb();
    const scheduler = new BatchScheduler({ enableLogging: false });
    schedulers.push(scheduler);

    await scheduler.start(db, undefined, false);
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + 4_100);

    expect(scheduler.getStatus().activeJobs).not.toContain('query_planner_stats');
    expect(projectIndexStat(db)).toBe('8 2 2');
    await scheduler.stop();
    db.close();
  });

  function seedPlannerStatsHistory(db: Database.Database, migrationAppliedAt: string): void {
    db.exec(`CREATE TABLE job_run (
      id TEXT PRIMARY KEY, job_name TEXT NOT NULL, trigger TEXT NOT NULL, started_at TEXT NOT NULL,
      ended_at TEXT NOT NULL, success INTEGER NOT NULL, duration_ms INTEGER NOT NULL,
      processed INTEGER, error_count INTEGER, details_json TEXT)`);
    db.exec('CREATE TABLE memento_schema_version (version TEXT PRIMARY KEY, applied_at TIMESTAMP, migration_name TEXT NOT NULL)');
    db.prepare(
      "INSERT INTO job_run VALUES ('r1', 'query_planner_stats', 'schedule', ?, ?, 1, 400, NULL, NULL, NULL)"
    ).run('2026-12-04T22:00:00.000Z', '2026-12-04T22:00:00.400Z');
    db.prepare("INSERT INTO memento_schema_version VALUES ('75.0', ?, 'm')").run(migrationAppliedAt);
  }

  it('앞 프로세스가 하루 안에 쟀으면 재기동 10분 뒤에도 다시 재지 않고 하루가 찰 때까지 미룬다', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-05T00:00:00.000Z'));
    const db = createStaleStatsDb();
    seedPlannerStatsHistory(db, '2026-12-04 21:00:00');
    const scheduler = new BatchScheduler({ enableLogging: false });
    schedulers.push(scheduler);

    await scheduler.start(db);
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + 4_100);
    expect(projectIndexStat(db)).toBe('8 2 2');

    await vi.advanceTimersByTimeAsync(22 * 60 * 60 * 1000);
    expect(projectIndexStat(db)).toBe('20 20 20');
    await scheduler.stop();
    db.close();
  });

  it('마지막 측정 뒤 마이그레이션이 적용됐으면 미루지 않고 기동 10분 뒤에 잰다', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-05T00:00:00.000Z'));
    const db = createStaleStatsDb();
    seedPlannerStatsHistory(db, '2026-12-04 23:00:00');
    const scheduler = new BatchScheduler({ enableLogging: false });
    schedulers.push(scheduler);

    await scheduler.start(db);
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + 4_100);
    expect(projectIndexStat(db)).toBe('20 20 20');
    await scheduler.stop();
    db.close();
  });
});
