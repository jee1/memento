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

  it('query_planner_stats 는 기동하자마자 이 연결에서 낡은 계획기 통계를 다시 잰다 (#1971)', async () => {
    vi.useFakeTimers();
    const db = new Database(':memory:');
    db.exec('CREATE TABLE item (project_id TEXT, type TEXT)');
    db.exec('CREATE INDEX idx_item_project_type ON item(project_id, type) WHERE project_id IS NOT NULL');
    const insert = db.prepare('INSERT INTO item VALUES (?, ?)');
    for (let i = 0; i < 40; i++) insert.run(i % 2 === 0 ? 'memento' : null, 'episodic');
    db.exec('ANALYZE');
    db.prepare("UPDATE sqlite_stat1 SET stat = '8 2 2' WHERE idx = 'idx_item_project_type'").run();
    db.exec('ANALYZE sqlite_schema');
    const scheduler = new BatchScheduler({ enableLogging: false });
    schedulers.push(scheduler);

    await scheduler.start(db, undefined, false);
    await vi.advanceTimersByTimeAsync(4_100);

    expect(scheduler.getStatus().activeJobs).toContain('query_planner_stats');
    const stat = db.prepare("SELECT stat FROM sqlite_stat1 WHERE idx = 'idx_item_project_type'").get() as { stat: string };
    expect(stat.stat).toBe('20 20 20');
    await scheduler.stop();
    db.close();
  });
});
