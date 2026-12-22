/**
 * 그림 설명 작업 행과 그 저장소 (#1937 단계 9, spec 21.3, 21.5).
 * fs 와 자식 프로세스를 쓰지 않는 SQL 모듈이라 꺼진 설치도 정적으로 불러도 된다. 함수는 모두 동기이고 트랜잭션은 부르는 쪽이 연다.
 */
import type Database from 'better-sqlite3';
import { AttachmentError, type DescriptionErrorCode } from './attachment-errors.js';
import { JOB_LEASE_MS, jobLease, type LeasedJobRow } from './attachment-job-lease.js';

export type DescriptionJobState = 'queued' | 'running' | 'cancelled';

export interface DescriptionJobRow extends LeasedJobRow {
  state: DescriptionJobState;
  /** epoch ms. 이 시각 전에는 점유하지 않는다 */
  next_attempt_at: number;
  /** 점유할 때 올리고 명령이 끝나면 되돌린다. 그래서 도는 중에 서버가 멈춘 횟수만 남는다 */
  interrupts: number;
  /** 모델 서버가 꺼졌거나 바빴던 횟수. 점유 순서와 다시 시도 간격에 쓴다 */
  unavailable: number;
  /** 글이 깨끗하지 않았거나 시간 상한을 넘은 횟수 */
  rejects: number;
}

/** queued 와 running 을 합친 상한. 넘으면 attachment_busy */
export const DESCRIPTION_QUEUE_LIMIT = 1000;
/** 도는 중에 서버가 이만큼 멈췄으면 다음 점유는 띄우지 않고 interrupted 로 끝낸다 */
export const DESCRIPTION_MAX_INTERRUPTS = 3;
/** 깨끗하지 않은 글과 시간 상한 초과를 합쳐 이 횟수째에 실패로 끝낸다 */
const DESCRIPTION_MAX_REJECTS = 3;
/** 만든 지 이만큼 지난 작업이 또 unavailable 이면 실패로 끝낸다. 나이만 보고 끝내지는 않는다 */
export const DESCRIPTION_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

/** unavailable 뒤 다른 대기 행이 쉬는 시간 */
const QUEUE_PAUSE_MS = 60_000;

export const descriptionLease = jobLease<DescriptionJobRow>('attachment_description_job');

/** 대기열이 차 있으면 attachment_busy. 넣는 트랜잭션 안에서 부른다 */
export function assertDescriptionQueueRoom(db: Database.Database): void {
  const { n } = db
    .prepare(`SELECT COUNT(*) AS n FROM attachment_description_job WHERE state IN ('queued', 'running')`)
    .get() as { n: number };
  if (n >= DESCRIPTION_QUEUE_LIMIT) throw new AttachmentError('attachment_busy', { kind: 'image' });
}

export interface NewDescriptionJob {
  id: string;
  memoryId: string;
  createdAt: string;
}

/** remember 가 기억 행을 쓰는 트랜잭션 안에서 부른다. 대기열 상한은 여기서 다시 본다 */
export function insertDescriptionJob(db: Database.Database, job: NewDescriptionJob): void {
  assertDescriptionQueueRoom(db);
  db.prepare(
    `INSERT INTO attachment_description_job (id, memory_id, state, next_attempt_at, created_at)
     VALUES (?, ?, 'queued', ?, ?)`,
  ).run(job.id, job.memoryId, Date.parse(job.createdAt), job.createdAt);
}

/**
 * DB 전체에서 하나만 돌게 한 문장으로 점유한다(21.3). 돌고 있는 행이 있거나, 취소된 행의 자식이 아직 남았으면 잡지 않는다.
 * unavailable 이 적은 행이 먼저라, 늘 실패하는 그림 하나가 대기열을 막지 않는다
 */
export function claimNextDescriptionJob(
  db: Database.Database,
  ownerJson: string,
  nowMs: number,
  leaseMs = JOB_LEASE_MS,
): DescriptionJobRow | null {
  const row = db
    .prepare(
      `UPDATE attachment_description_job SET state = 'running', lease_owner = ?, lease_until = ?, interrupts = interrupts + 1, started_at = ?
        WHERE id = (SELECT id FROM attachment_description_job
                     WHERE state = 'queued' AND next_attempt_at <= ? ORDER BY unavailable, created_at, id LIMIT 1)
          AND NOT EXISTS (SELECT 1 FROM attachment_description_job WHERE state = 'running' OR (state = 'cancelled' AND child IS NOT NULL))
        RETURNING *`,
    )
    .get(ownerJson, nowMs + leaseMs, new Date(nowMs).toISOString(), nowMs) as DescriptionJobRow | undefined;
  return row ?? null;
}

export function deleteDescriptionJob(db: Database.Database, id: string): void {
  db.prepare(`DELETE FROM attachment_description_job WHERE id = ?`).run(id);
}

/** 조회용: 작업 id 별 대기, 진행 상태. 지운 기억의 행(cancelled)은 걸리지 않는다 */
export function descriptionJobStatesFor(db: Database.Database, memoryIds: readonly string[]): Map<string, 'queued' | 'running'> {
  const rows = db
    .prepare(
      `SELECT id, state FROM attachment_description_job
        WHERE state IN ('queued', 'running') AND memory_id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(memoryIds)) as Array<{ id: string; state: 'queued' | 'running' }>;
  return new Map(rows.map((r) => [r.id, r.state]));
}

/** 이번 것까지 센 횟수로 1, 2, 4, 8, 16분, 그 뒤 30분 */
export function descriptionRetryDelayMs(unavailable: number): number {
  if (unavailable >= 6) return 30 * 60 * 1000;
  return 2 ** (unavailable - 1) * 60 * 1000;
}

/**
 * 끝난 명령의 실패를 보고 running 인 행을 대기열로 되돌린다. 되돌렸으면 true, 더 돌리지 않을 실패면 아무것도 쓰지 않고 false.
 * 주인 칸이 읽어 둔 값과 다르면(되찾기, 취소) 쓰지 않고 false 다
 */
export function retryDescriptionJob(
  db: Database.Database,
  job: DescriptionJobRow,
  error: DescriptionErrorCode,
  nowMs: number,
): boolean {
  let { unavailable, rejects } = job;
  let nextAttemptAt = nowMs;
  switch (error) {
    case 'attachment_description_unavailable':
      if (nowMs - Date.parse(job.created_at) >= DESCRIPTION_MAX_AGE_MS) return false;
      unavailable += 1;
      nextAttemptAt = nowMs + descriptionRetryDelayMs(unavailable);
      break;
    case 'attachment_description_unclean':
    case 'attachment_conversion_timeout':
      rejects += 1;
      if (rejects >= DESCRIPTION_MAX_REJECTS) return false;
      break;
    default:
      return false;
  }
  const { changes } = db
    .prepare(
      `UPDATE attachment_description_job
          SET state = 'queued', lease_owner = NULL, lease_until = NULL, child = NULL,
              unavailable = ?, rejects = ?, interrupts = MAX(interrupts - 1, 0), next_attempt_at = ?
        WHERE id = ? AND state = 'running' AND lease_owner IS ?`,
    )
    .run(unavailable, rejects, nextAttemptAt, job.id, job.lease_owner);
  if (changes === 0) return false;
  if (error === 'attachment_description_unavailable') {
    // 꺼진 서버에 대기 중인 그림 수만큼 잇달아 요청하지 않는다
    const earliest = nowMs + QUEUE_PAUSE_MS;
    db.prepare(`UPDATE attachment_description_job SET next_attempt_at = ? WHERE state = 'queued' AND next_attempt_at < ?`).run(earliest, earliest);
  }
  return true;
}
