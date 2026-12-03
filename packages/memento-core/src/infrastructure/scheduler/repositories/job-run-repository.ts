/**
 * Durable batch job execution history repository (Issue #833).
 * Stateless, db-per-call — follows forgetting-event-repository pattern.
 */

import type Database from 'better-sqlite3';
import { randomUUID } from 'crypto';
import { DatabaseUtils } from '../../../shared/utils/database.js';

export type JobRunTrigger = 'schedule' | 'manual';

export interface JobRunInsert {
  job_name: string;
  trigger: JobRunTrigger;
  started_at: string;
  ended_at: string;
  success: boolean;
  duration_ms: number;
  processed?: number | null;
  error_count?: number | null;
  details_json?: string | null;
}

export interface JobRunRow {
  id: string;
  job_name: string;
  trigger: JobRunTrigger;
  started_at: string;
  ended_at: string;
  success: number;
  duration_ms: number;
  processed: number | null;
  error_count: number | null;
  details_json: string | null;
}

export interface ListJobRunsOptions {
  jobName?: string;
  limit?: number;
}

export interface JobRunImpactAggregate {
  failedRunCount: number;
  durationMsSum: number;
  successRunCount: number;
  lastFailedAt: string | null;
  /** 저장된 job_run 중 가장 오래된 started_at (없으면 null). */
  dataSince: string | null;
  /** #1146: failed duration_ms summed per UTC day (YYYY-MM-DD), ascending; only days with failures. */
  failedDurationByDay: Array<{ day: string; ms: number }>;
}

/** 고정 SQL 조각이다(잡 이름만 키로 고르고 사용자 입력은 들어가지 않는다). */
const COMPLETED_RUN_CONDITIONS: Readonly<Record<string, string>> = {
  // 판정이 끝나고(completed) 쌍 실패가 없어야 한다. deferred(429), not_configured, skipped(꺼짐)는 제외.
  supersede_candidate_scan: `json_extract(details_json, '$.status') = 'completed' AND COALESCE(json_extract(details_json, '$.failed'), 0) = 0`,
  // 실행 결과가 있고, 모델 드리프트나 겹친 실행으로 건너뛰지 않았고, 한도(deferred_count)나 판정기 429(judgeDeferredClusters)로
  // 미룬 군집이 없고, 군집 오류(error_count)도 없어야 한다.
  sleep_consolidation_batch: `json_extract(details_json, '$.clustersFound') IS NOT NULL AND json_extract(details_json, '$.skipped') IS NULL AND json_extract(details_json, '$.skippedDueToConcurrentRun') IS NULL AND COALESCE(json_extract(details_json, '$.deferred_count'), 0) = 0 AND COALESCE(json_extract(details_json, '$.judgeDeferredClusters'), 0) = 0 AND COALESCE(error_count, 0) = 0`,
};

export class JobRunRepository {
  append(db: Database.Database, input: JobRunInsert): JobRunRow {
    const id = `jr_${Date.now()}_${randomUUID().slice(0, 8)}`;
    DatabaseUtils.run(
      db,
      `INSERT INTO job_run (
        id, job_name, trigger, started_at, ended_at, success, duration_ms, processed, error_count, details_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.job_name,
        input.trigger,
        input.started_at,
        input.ended_at,
        input.success ? 1 : 0,
        input.duration_ms,
        input.processed ?? null,
        input.error_count ?? null,
        input.details_json ?? null,
      ],
    );
    return this.getById(db, id)!;
  }

  getById(db: Database.Database, id: string): JobRunRow | null {
    const row = DatabaseUtils.get(
      db,
      `SELECT id, job_name, trigger, started_at, ended_at, success, duration_ms, processed, error_count, details_json
         FROM job_run WHERE id = ?`,
      [id],
    ) as JobRunRow | undefined;
    return row ?? null;
  }

  /**
   * Issue #1944: 실제로 끝난 가장 최근 실행의 시작 시각. 기동 때 간격이 안 지난 유료 잡을 건너뛰는 데 쓴다.
   * 모델 판정이 429 로 밀리거나, 모델이 설정되지 않았거나, 꺼진 채 수동으로 돌린 실행도 success=1 로 남는다.
   * 그런 실행이 건너뛰기 근거가 되면 판정 없이 하루를 건너뛰므로 잡마다 「끝났다」의 조건을 details_json 으로 더 건다.
   * 조건이 등록되지 않은 잡은 success=1 만 본다. success 기록과 목록, 대시보드 표시는 바꾸지 않는다.
   */
  lastCompletedStartedAt(db: Database.Database, jobName: string): string | null {
    const completion = Object.hasOwn(COMPLETED_RUN_CONDITIONS, jobName) ? COMPLETED_RUN_CONDITIONS[jobName] : undefined;
    const row = DatabaseUtils.get(
      db,
      `SELECT MAX(started_at) AS started_at FROM job_run WHERE job_name = ? AND success = 1${completion ? ` AND ${completion}` : ''}`,
      [jobName],
    ) as { started_at: string | null } | undefined;
    return row?.started_at ?? null;
  }

  /** Newest-first; limit clamped to 1..100 (default 50). */
  list(db: Database.Database, options: ListJobRunsOptions = {}): JobRunRow[] {
    const limit = Math.min(Math.max(Math.floor(options.limit ?? 50), 1), 100);
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (options.jobName) {
      clauses.push('job_name = ?');
      params.push(options.jobName);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(limit);

    return DatabaseUtils.all(
      db,
      `SELECT id, job_name, trigger, started_at, ended_at, success, duration_ms, processed, error_count, details_json
         FROM job_run
         ${where}
         ORDER BY started_at DESC, id DESC
         LIMIT ?`,
      params,
    ) as JobRunRow[];
  }

  /** Issue #833 (aligned with #810): ISO cutoff computed in JS, never raw SQL CURRENT_TIMESTAMP. */
  deleteExpired(db: Database.Database, retentionDays: number): number {
    const cutoff = new Date(Date.now() - retentionDays * 86_400_000).toISOString();
    const result = DatabaseUtils.run(db, `DELETE FROM job_run WHERE started_at < ?`, [cutoff]);
    return result.changes;
  }

  /**
   * Issue #1199: keep only the newest `keepPerJob` successful runs of each job.
   * Heartbeat jobs (30–60 s) otherwise dominate the table long before the age cutoff.
   * Failed runs are never removed here — only by `deleteExpired`.
   */
  deleteExcessSuccessRuns(db: Database.Database, keepPerJob: number): number {
    const result = DatabaseUtils.run(
      db,
      `DELETE FROM job_run WHERE id IN (
         SELECT id FROM (
           SELECT id, ROW_NUMBER() OVER (PARTITION BY job_name ORDER BY started_at DESC, id DESC) AS rn
             FROM job_run WHERE success = 1
         ) WHERE rn > ?
       )`,
      [keepPerJob],
    );
    return result.changes;
  }

  aggregateFailedDurationSince(db: Database.Database, sinceIso: string): JobRunImpactAggregate {
    const failed = db
      .prepare(
        `SELECT COUNT(*) AS n, COALESCE(SUM(duration_ms), 0) AS ms, MAX(started_at) AS last
         FROM job_run WHERE success = 0 AND started_at >= ?`,
      )
      .get(sinceIso) as { n: number; ms: number; last: string | null } | undefined;
    const success = db
      .prepare(`SELECT COUNT(*) AS n FROM job_run WHERE success = 1 AND started_at >= ?`)
      .get(sinceIso) as { n: number } | undefined;
    const oldest = db
      .prepare(`SELECT MIN(started_at) AS oldest FROM job_run`)
      .get() as { oldest: string | null } | undefined;
    const byDay = db
      .prepare(
        `SELECT substr(started_at, 1, 10) AS day, COALESCE(SUM(duration_ms), 0) AS ms
         FROM job_run WHERE success = 0 AND started_at >= ?
         GROUP BY day ORDER BY day`,
      )
      .all(sinceIso) as Array<{ day: string; ms: number }>;
    return {
      failedRunCount: Number(failed?.n ?? 0),
      durationMsSum: Number(failed?.ms ?? 0),
      successRunCount: Number(success?.n ?? 0),
      lastFailedAt: failed?.last ?? null,
      dataSince: oldest?.oldest ?? null,
      failedDurationByDay: byDay.map((row) => ({ day: row.day, ms: Number(row.ms) })),
    };
  }
}

/**
 * Soft-fail append helper for callers (schedule coordinator, manual admin route).
 * Never throws — append failures must not flip the primary job success/failure outcome (FR-004).
 * @returns inserted id, or null on soft-fail / missing db (Issue #834: flush logs after append).
 */
export function appendJobRunSafe(
  db: Database.Database | null | undefined,
  input: JobRunInsert,
  log: (message: string, data?: unknown) => void = () => {},
): string | null {
  if (!db) {
    return null;
  }
  try {
    return new JobRunRepository().append(db, input).id;
  } catch (error) {
    log('job_run append failed (soft-fail)', {
      jobName: input.job_name,
      trigger: input.trigger,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
