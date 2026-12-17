/**
 * 받아쓰기 일꾼(#1937 단계 4, spec 19.2). 서버 프로세스마다 하나, DB 전체에서 받아쓰기 하나만 돈다(점유 문장).
 * 쓰기는 모두 workerWrite 규칙을 따른다. 사본 경로와 받아쓴 글은 로그에 남기지 않는다.
 */
import type Database from 'better-sqlite3';
import { logger } from '../../../shared/utils/logger.js';
import type { TranscriptionErrorCode } from './attachment-errors.js';
import { hostMark, processMarkOf, signalGroup, terminateRecordedGroup, type HostMark } from './attachment-proc.js';
import { createWorkDir, hasSpoolFile, removeJobFiles, resolveSpoolRoot, spoolPathFor } from './attachment-stt-spool.js';
import { defaultTimeLimitMs, runTranscriptionCleanup, workerWrite } from './attachment-transcription-cleanup.js';
import {
  claimNextJob,
  deleteJob,
  formatProcessMark,
  markJobDone,
  parseProcessMark,
  type ProcessMark,
  readJob,
  recordChild,
  renewLease,
  requeueJob,
  TRANSCRIPTION_LEASE_MS,
  TRANSCRIPTION_MAX_ATTEMPTS,
  TRANSCRIPTION_RENEW_MS,
  type TranscriptionJobRow,
} from './attachment-transcription-job.js';

export { workerWrite };

export type TranscriptionOutcome =
  | { ok: true; text: string; converter: string }
  | { ok: false; error: TranscriptionErrorCode };

/** pid 는 프로세스 묶음 우두머리(detached). outcome 은 자식이 끝나면 정해진다 */
export interface TranscriptionRun {
  pid: number;
  outcome: Promise<TranscriptionOutcome>;
}

export interface TranscriptionRunner {
  start(job: TranscriptionJobRow, paths: { spoolPath: string; workDir: string }): TranscriptionRun;
}

export interface TranscriptionWorkerDeps {
  runner: TranscriptionRunner;
  /**
   * 끝내는 트랜잭션 안에서 불린다(본문 쓰기). 행이 아직 이 일꾼의 running 일 때만. 본문을 썼으면 true.
   * 쓰지 않을 끝(그 소리 항목이 없음)이면 행을 스스로 지운다. 그때 아래 markJobDone 은 0행이다
   */
  writeResult?: (db: Database.Database, job: TranscriptionJobRow, outcome: TranscriptionOutcome) => boolean;
  /** 결과 쓰기가 던져 행만 지우는 끝. 지우는 트랜잭션 안에서 불린다(#2110) */
  recordWriteFailure?: (db: Database.Database, job: TranscriptionJobRow, outcome: TranscriptionOutcome) => void;
  /** 본문을 쓴 끝내기가 커밋된 뒤(임베딩, 관계 추출 같은 뒤처리) */
  afterResult?: (job: TranscriptionJobRow) => void;
  now?: () => number;
  tickMs?: number;
  renewMs?: number;
  leaseMs?: number;
  /** 미룬 쓰기를 다시 해 보는 간격 */
  retryMs?: number;
  /** stop 의 SIGTERM 뒤 SIGKILL 까지 */
  killGraceMs?: number;
  timeLimitMs?: (job: TranscriptionJobRow) => number;
  host?: HostMark;
}

const INTERRUPTED: TranscriptionOutcome = { ok: false, error: 'attachment_transcription_interrupted' };
const START_FAILED: TranscriptionOutcome = { ok: false, error: 'attachment_conversion_failed' };

interface ActiveRun {
  job: TranscriptionJobRow;
  /** 띄울 때 읽은 시작 표시. 신호 전에 대조해 재사용된 pid 의 묶음을 건드리지 않는다 */
  child: ProcessMark;
  outcome: Promise<unknown>;
  /** 우두머리가 끝났다(outcome 결정). 시작 표시가 없는 기계에서 끝난 pid 에 신호를 보내지 않으려는 것 */
  exited: boolean;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function errorCode(error: unknown): string {
  return String((error as { code?: unknown })?.code ?? (error as Error)?.name ?? 'unknown');
}

export class TranscriptionWorker {
  private readonly now: () => number;
  private readonly host: HostMark;
  private readonly owner: string;
  private readonly root: string | null;
  private readonly tickMs: number;
  private readonly renewMs: number;
  private readonly leaseMs: number;
  private readonly retryMs: number;
  private readonly killGraceMs: number;
  private interval: NodeJS.Timeout | null = null;
  private soon: NodeJS.Timeout | null = null;
  private busy = false;
  private active: ActiveRun | null = null;
  private stopped = false;
  private stopping: Promise<void> | null = null;

  constructor(
    private readonly db: Database.Database,
    private readonly deps: TranscriptionWorkerDeps,
  ) {
    this.now = deps.now ?? Date.now;
    this.host = deps.host ?? hostMark();
    this.owner = formatProcessMark(processMarkOf(process.pid, this.host));
    this.root = resolveSpoolRoot(db.name);
    this.tickMs = deps.tickMs ?? 60_000;
    this.renewMs = deps.renewMs ?? TRANSCRIPTION_RENEW_MS;
    this.leaseMs = deps.leaseMs ?? TRANSCRIPTION_LEASE_MS;
    this.retryMs = deps.retryMs ?? 100;
    this.killGraceMs = deps.killGraceMs ?? 3000;
  }

  start(): void {
    if (this.stopped || this.interval) return;
    this.interval = setInterval(() => this.tick(true), this.tickMs);
    this.interval.unref();
    this.schedule(0, true);
  }

  /** 같은 프로세스가 작업을 넣은 직후 부른다 */
  wake(): void {
    this.schedule(0, false);
  }

  /** 행을 queued 로 되돌려 커밋하고(child 는 남김) 자식 묶음에 SIGTERM, 유예 뒤 SIGKILL */
  stop(): Promise<void> {
    if (!this.stopping) this.stopping = this.shutdown();
    return this.stopping;
  }

  private schedule(ms: number, full: boolean): void {
    if (this.stopped || this.soon) return;
    this.soon = setTimeout(() => {
      this.soon = null;
      this.tick(full);
    }, ms);
    this.soon.unref();
  }

  /** 동기라 겹치지 않는다. 돌리기만 비동기로 이어진다 */
  private tick(full: boolean): void {
    if (this.stopped) return;
    try {
      if (full) {
        runTranscriptionCleanup(this.db, {
          now: this.now(),
          here: this.host,
          timeLimitMs: this.deps.timeLimitMs ?? defaultTimeLimitMs,
          // 돌리던 작업이 오류로 끊겨 running 으로 남은 행도 기한이 지나면 되찾는다
          idleOwner: this.busy ? undefined : this.owner,
        });
      }
      if (this.busy) return;
      const claimed = workerWrite(this.db, () => claimNextJob(this.db, this.owner, this.now(), this.leaseMs));
      if (claimed === 'deferred') {
        this.schedule(this.retryMs, false);
        return;
      }
      if (!claimed) return;
      this.busy = true;
      void this.run(claimed)
        .catch((error: unknown) => {
          logger.warn('받아쓰기 작업을 돌리지 못했습니다', { code: errorCode(error) });
          // 자식을 남기지 않는다. 행은 기한이 지나면 되찾기가 대기열로 되돌린다
          if (this.active) this.signalChild(this.active, 'SIGKILL');
        })
        .finally(() => {
          this.busy = false;
          this.active = null;
          this.wake();
        });
    } catch (error) {
      logger.warn('받아쓰기 일꾼 차례가 실패했습니다', { code: errorCode(error) });
    }
  }

  private async run(job: TranscriptionJobRow): Promise<void> {
    // 앞선 정상 종료가 남긴 자식 기록. 다음 점유가 끝낸다(spec 19.2)
    const leftover = parseProcessMark(job.child);
    if (leftover) terminateRecordedGroup(leftover, this.host);
    const root = this.root;
    if (job.attempts > TRANSCRIPTION_MAX_ATTEMPTS || !root || !hasSpoolFile(root, job.id, job.spool_ext)) {
      await this.finish(job, INTERRUPTED, null);
      return;
    }
    let run: TranscriptionRun;
    try {
      const workDir = createWorkDir(root, job.id);
      run = this.deps.runner.start(job, { spoolPath: spoolPathFor(root, job.id, job.spool_ext), workDir });
    } catch {
      await this.finish(job, START_FAILED, null);
      return;
    }
    const outcome = run.outcome.catch((): TranscriptionOutcome => START_FAILED);
    const child = processMarkOf(run.pid, this.host);
    const active: ActiveRun = { job, child, outcome, exited: false };
    void outcome.then(() => {
      active.exited = true;
    });
    this.active = active;
    const childJson = formatProcessMark(child);
    const recorded = await this.writeSoon(() => recordChild(this.db, job.id, this.owner, childJson));
    if (this.stopped) return;
    if (recorded === 0) {
      this.lose(job, active);
      return;
    }
    let lost = false;
    const renew = setInterval(() => {
      if (this.stopped || lost) return;
      // 타이머 안의 throw 는 서버를 내린다. 오류는 코드만 남기고 다음 차례에 다시 해 본다
      try {
        const changed = workerWrite(this.db, () => renewLease(this.db, job.id, this.owner, this.now(), this.leaseMs));
        if (changed === 0) {
          lost = true;
          this.lose(job, active);
        }
      } catch (error) {
        logger.warn('받아쓰기 작업 기한을 늘리지 못했습니다', { code: errorCode(error) });
      }
    }, this.renewMs);
    renew.unref();
    try {
      const result = await outcome;
      if (this.stopped || lost) return;
      // 끝내기가 미뤄지는 동안에도 연장은 계속 돈다
      await this.finish(job, result, active);
    } finally {
      clearInterval(renew);
    }
  }

  /** 행이 아직 이 일꾼의 running 일 때만 결과 훅과 done(성공) 또는 행 지우기(실패). 커밋 뒤 사본과 작업 폴더를 지운다 */
  private async finish(job: TranscriptionJobRow, outcome: TranscriptionOutcome, active: ActiveRun | null): Promise<void> {
    let wrote = false;
    const apply = (withResult: boolean) => () => {
      const row = readJob(this.db, job.id);
      if (!row || row.state !== 'running' || row.lease_owner !== this.owner) return false;
      wrote = withResult && this.deps.writeResult?.(this.db, row, outcome) === true;
      if (!withResult) this.tryRecordWriteFailure(row, outcome);
      if (outcome.ok && withResult) markJobDone(this.db, job.id, this.owner);
      else deleteJob(this.db, job.id);
      return true;
    };
    let finished: boolean | 'deferred';
    try {
      finished = await this.writeSoon(apply(true));
    } catch (error) {
      // 결과 쓰기가 던지면 행이 running 으로 남아 대기열 전체가 막힌다. 행만 지워 다음 작업을 잇는다
      logger.warn('받아쓰기 결과를 쓰지 못했습니다', { code: errorCode(error) });
      wrote = false;
      finished = await this.writeSoon(apply(false));
    }
    if (finished === true && wrote) this.runAfterResult(job);
    if (this.stopped || finished === 'deferred') return;
    if (finished) {
      // 못 지운 사본은 done 행을 보고 사본 정리가 다시 지운다
      if (this.root) removeJobFiles(this.root, job.id);
    } else {
      this.lose(job, active);
    }
  }

  /** 기록이 던져도 행은 지워야 대기열이 막히지 않는다 */
  private tryRecordWriteFailure(job: TranscriptionJobRow, outcome: TranscriptionOutcome): void {
    try {
      this.deps.recordWriteFailure?.(this.db, job, outcome);
    } catch (error) {
      logger.warn('받아쓰기 실패 기록을 남기지 못했습니다', { code: errorCode(error) });
    }
  }

  private runAfterResult(job: TranscriptionJobRow): void {
    try {
      this.deps.afterResult?.(job);
    } catch (error) {
      logger.warn('받아쓰기 뒤처리를 시작하지 못했습니다', { code: errorCode(error) });
    }
  }

  /**
   * 행이 더는 이 일꾼의 것이 아니다. 자식 묶음을 끝내고 행을 다시 읽는다.
   * cancelled 면 사본, 작업 폴더, 행을 지우고, 없으면 사본과 작업 폴더만, 다른 주인이나 queued 면 사본을 둔다
   */
  private lose(job: TranscriptionJobRow, active: ActiveRun | null): void {
    if (active) this.signalChild(active, 'SIGKILL');
    const row = readJob(this.db, job.id);
    if (row && row.state !== 'cancelled') return;
    // 못 지웠으면 행을 남겨 정리가 다시 본다
    if (this.root && !removeJobFiles(this.root, job.id)) return;
    if (row) {
      workerWrite(this.db, () => {
        if (readJob(this.db, job.id)?.state === 'cancelled') deleteJob(this.db, job.id);
      });
    }
  }

  /** 미뤄지면 짧게 쉬고 다시. 멈추는 중이면 untilMs 까지만 */
  private async writeSoon<T>(fn: () => T, untilMs?: number): Promise<T | 'deferred'> {
    for (;;) {
      const result = workerWrite(this.db, fn);
      if (result !== 'deferred') return result;
      if (untilMs === undefined ? this.stopped : Date.now() >= untilMs) return 'deferred';
      await sleep(this.retryMs);
    }
  }

  private async shutdown(): Promise<void> {
    this.stopped = true;
    if (this.interval) clearInterval(this.interval);
    if (this.soon) clearTimeout(this.soon);
    this.interval = this.soon = null;
    const active = this.active;
    if (!active) return;
    try {
      // 정상 종료도 시도 횟수에 든다. child 는 남겨 다음 점유나 되찾기가 끝내게 한다
      await this.writeSoon(() => requeueJob(this.db, active.job.id, this.owner, true), Date.now() + this.killGraceMs);
    } catch (error) {
      logger.warn('받아쓰기 작업을 대기열로 되돌리지 못했습니다', { code: errorCode(error) });
    }
    this.signalChild(active, 'SIGTERM');
    await Promise.race([active.outcome, sleep(this.killGraceMs)]);
    // 우두머리가 끝나도 손자가 남기도 해 묶음에 늘 SIGKILL
    this.signalChild(active, 'SIGKILL');
  }

  /**
   * 돌리던 자식 묶음에 신호. 시작 표시가 있으면 대조해 재사용된 pid 의 묶음을 건드리지 않는다.
   * 시작 표시가 없는 기계(/proc 없음)는 우두머리가 아직 끝나지 않았을 때만 보낸다(손자는 남기도 한다, spec 19.2 한계)
   */
  private signalChild(active: ActiveRun, signal: NodeJS.Signals): void {
    if (active.child.startTime !== '') terminateRecordedGroup(active.child, this.host, signal);
    else if (!active.exited) signalGroup(active.child.pid, signal);
  }
}
