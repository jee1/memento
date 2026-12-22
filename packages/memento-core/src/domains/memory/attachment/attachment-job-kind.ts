/**
 * 일꾼과 정리가 작업 표 하나를 다루는 데 필요한 것 (#1937 spec 19.2, 21.3). 받아쓰기와 그림 설명이 하나씩 갖는다.
 * 점유 연장, 되찾기, 자식 끝내기, 사본 지우기의 순서는 공용 일꾼(attachment-job-worker.ts)과 정리(attachment-job-cleanup.ts)에 있다.
 */
import type Database from 'better-sqlite3';
import type { JobLease, LeasedJobRow } from './attachment-job-lease.js';
import type { SpoolFileExt } from './attachment-stt-spool.js';

export interface JobOutcome {
  ok: boolean;
}

/** pid 는 프로세스 묶음 우두머리(detached). outcome 은 자식이 끝나면 정해진다 */
export interface JobRun<Outcome extends JobOutcome> {
  pid: number;
  outcome: Promise<Outcome>;
}

export interface JobRunner<Row extends LeasedJobRow, Outcome extends JobOutcome> {
  start(job: Row, paths: { spoolPath: string; workDir: string }): JobRun<Outcome>;
}

export interface JobKind<Row extends LeasedJobRow, Outcome extends JobOutcome> {
  /** 로그 문구에 쓰는 이름 */
  label: string;
  lease: JobLease<Row>;
  /** DB 전체에서 하나만 돌게 한 문장으로 점유한다 */
  claim(db: Database.Database, ownerJson: string, nowMs: number, leaseMs?: number): Row | null;
  /** 끊긴 횟수가 상한을 넘어 띄우지 않고 interrupted 로 끝낼 행인가 */
  exhausted(job: Row): boolean;
  /** 행(과 딸린 행)을 지운다 */
  remove(db: Database.Database, id: string): void;
  /** 결과를 쓴 성공한 끝내기가 행을 두는 법 */
  complete(db: Database.Database, id: string, ownerJson: string): void;
  /** 끝내는 트랜잭션 안에서 먼저 불린다. 나중에 다시 돌리게 대기열로 되돌렸으면 true: 결과를 쓰지 않고 사본을 남긴다 */
  retry?(db: Database.Database, job: Row, outcome: Outcome, nowMs: number): boolean;
  /** DB 폴더가 없는 지정(:memory: 등)이면 null */
  spoolRoot(dbName: string): string | null;
  spoolExt(job: Row): SpoolFileExt;
  /** 사본 폴더를 가리키는 운영자 문구(실제 경로를 넣지 않는다) */
  spoolLabel: string;
  timeLimitMs(job: Row): number;
  interrupted: Outcome;
  spoolMissing: Outcome;
  startFailed: Outcome;
}
