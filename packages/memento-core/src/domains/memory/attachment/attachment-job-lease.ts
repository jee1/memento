/**
 * 첨부 작업 표(받아쓰기 19.2, 그림 설명 21.3)가 함께 쓰는 점유 칸과 그 SQL (#1937).
 * 두 표는 id, memory_id, state, lease_owner, lease_until, child, created_at, started_at 칸의 이름과 뜻이 같다.
 * 점유 문장, 끝난 행을 두는 법, 지우는 법은 표마다 달라 각 작업 모듈에 있다.
 * fs 와 자식 프로세스를 쓰지 않는다. 함수는 모두 동기이고 트랜잭션을 열지 않는다.
 */
import type Database from 'better-sqlite3';

export const JOB_LEASE_MS = 120_000;
export const JOB_RENEW_MS = 30_000;

/** 같은 boot, 같은 pid 네임스페이스 안에서 pid 와 시작 표시(/proc/<pid>/stat 의 starttime)가 프로세스 하나를 가리킨다 */
export interface ProcessMark {
  bootId: string;
  pidNs: string;
  pid: number;
  /** 읽지 못했으면 빈 값. 빈 값은 어느 시작 표시와도 다르다 */
  startTime: string;
}

export function formatProcessMark(mark: ProcessMark): string {
  return JSON.stringify({ bootId: mark.bootId, pidNs: mark.pidNs, pid: mark.pid, startTime: mark.startTime });
}

/** 깨졌거나 손으로 고친 값은 null. 부르는 쪽은 null 을 「주인 없음」 으로 본다 */
export function parseProcessMark(text: string | null | undefined): ProcessMark | null {
  if (!text) return null;
  try {
    const v = JSON.parse(text) as Partial<ProcessMark>;
    if (typeof v.bootId !== 'string' || typeof v.pidNs !== 'string' || typeof v.startTime !== 'string') return null;
    if (typeof v.pid !== 'number' || !Number.isInteger(v.pid) || v.pid <= 1) return null;
    return { bootId: v.bootId, pidNs: v.pidNs, pid: v.pid, startTime: v.startTime };
  } catch {
    return null;
  }
}

export interface LeasedJobRow {
  id: string;
  memory_id: string;
  state: string;
  /** ProcessMark JSON */
  lease_owner: string | null;
  /** epoch ms */
  lease_until: number | null;
  /** ProcessMark JSON. 프로세스 묶음 우두머리 */
  child: string | null;
  created_at: string;
  started_at: string | null;
}

export interface JobLease<Row extends LeasedJobRow> {
  hasTable(db: Database.Database): boolean;
  read(db: Database.Database, id: string): Row | null;
  /** 0 이면 그 행은 이제 자기 것이 아니다(취소, 정리로 지워짐, 다른 프로세스가 되찾음) */
  renew(db: Database.Database, id: string, ownerJson: string, nowMs: number, leaseMs?: number): number;
  recordChild(db: Database.Database, id: string, ownerJson: string, childJson: string): number;
  /**
   * running 을 queued 로 되돌린다. 읽어 둔 주인 칸 그대로일 때만(되찾기, 정상 종료). 주인 칸이 비었거나 깨진 행도 되찾기가 되돌린다.
   * 정상 종료는 child 를 남겨 다음 점유가 끝내게 하고, 되찾기는 자식을 끝낸 뒤 비운다
   */
  requeue(db: Database.Database, id: string, expectedOwnerJson: string | null, keepChild: boolean): number;
  listExpiredRunning(db: Database.Database, nowMs: number): Row[];
  listCancelled(db: Database.Database): Row[];
  /** 사본 이름(작업 id)마다 행 상태. 정리가 남길 사본과 지울 사본을 가른다 */
  statesById(db: Database.Database): Map<string, Row['state']>;
}

/** table 은 아래 두 이름뿐이라 SQL 에 그대로 넣는다 */
export function jobLease<Row extends LeasedJobRow>(
  table: 'attachment_transcription_job' | 'attachment_description_job',
): JobLease<Row> {
  return {
    hasTable: (db) => db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table) !== undefined,
    read: (db, id) => (db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id) as Row | undefined) ?? null,
    renew: (db, id, ownerJson, nowMs, leaseMs = JOB_LEASE_MS) =>
      db
        .prepare(`UPDATE ${table} SET lease_until = ? WHERE id = ? AND lease_owner = ? AND state = 'running'`)
        .run(nowMs + leaseMs, id, ownerJson).changes,
    recordChild: (db, id, ownerJson, childJson) =>
      db.prepare(`UPDATE ${table} SET child = ? WHERE id = ? AND lease_owner = ? AND state = 'running'`).run(childJson, id, ownerJson).changes,
    requeue: (db, id, expectedOwnerJson, keepChild) =>
      db
        .prepare(
          `UPDATE ${table} SET state = 'queued', lease_owner = NULL, lease_until = NULL, child = CASE WHEN ? THEN child ELSE NULL END
            WHERE id = ? AND state = 'running' AND lease_owner IS ?`,
        )
        .run(keepChild ? 1 : 0, id, expectedOwnerJson).changes,
    listExpiredRunning: (db, nowMs) =>
      db
        .prepare(`SELECT * FROM ${table} WHERE state = 'running' AND (lease_until IS NULL OR lease_until < ?) ORDER BY created_at, id`)
        .all(nowMs) as Row[],
    listCancelled: (db) => db.prepare(`SELECT * FROM ${table} WHERE state = 'cancelled' ORDER BY created_at, id`).all() as Row[],
    statesById: (db) => {
      const rows = db.prepare(`SELECT id, state FROM ${table}`).all() as Array<{ id: string; state: Row['state'] }>;
      return new Map(rows.map((r) => [r.id, r.state]));
    },
  };
}
