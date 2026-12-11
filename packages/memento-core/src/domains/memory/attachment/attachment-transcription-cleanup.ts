/**
 * 받아쓰기 되찾기와 정리(#1937 단계 4, spec 19.2, 19.5). 기동 때 한 번(꺼진 설치도), 일꾼이 60초마다, wipe_memory 가 커밋 직후 부른다.
 * 남은 상태에서 다시 계산하므로 몇 번 불러도, 어디서 끊겨도 같은 끝으로 모인다. 모두 동기다.
 */
import type Database from 'better-sqlite3';
import { mementoConfig } from '../../../shared/config/index.js';
import { logger } from '../../../shared/utils/logger.js';
import { hostMark, ownerLiveness, terminateRecordedGroup, type HostMark } from './attachment-proc.js';
import { jobIdOfEntry, listSpoolEntries, removeJobFiles, removeSpoolEntry, resolveSpoolRoot } from './attachment-stt-spool.js';
import {
  deleteJob,
  jobStatesById,
  listCancelled,
  listExpiredRunning,
  parseProcessMark,
  readJob,
  requeueJob,
  type TranscriptionJobRow,
} from './attachment-transcription-job.js';

/** 다른 네임스페이스의 주인과 자식을 기다리는 여유 */
const FOREIGN_GRACE_MS = 60_000;
/** remember 가 사본을 다 쓰고 행을 넣기 전의 사본을 지우지 않으려는 나이(호출은 300초 안에 끝난다) */
const ROWLESS_SPOOL_AGE_MS = 10 * 60_000;
const WRITE_BUSY_TIMEOUT_MS = 200;

/**
 * 일꾼과 정리의 쓰기 규칙(spec 19.2). 같은 연결에 열린 트랜잭션이 있으면 savepoint 로 들어가 남의 되돌림에 휩쓸리므로 쓰지 않는다.
 * 쓰기는 await 없는 immediate 트랜잭션 하나. 다른 연결이 쓰기 잠금을 쥐었으면(SQLITE_BUSY) 역시 미룬다
 */
export function workerWrite<T>(db: Database.Database, fn: () => T): T | 'deferred' {
  if (db.inTransaction) return 'deferred';
  const previous = db.pragma('busy_timeout', { simple: true }) as number;
  db.pragma(`busy_timeout = ${WRITE_BUSY_TIMEOUT_MS}`);
  try {
    return db.transaction(fn).immediate();
  } catch (error) {
    if (String((error as { code?: unknown }).code ?? '').startsWith('SQLITE_BUSY')) return 'deferred';
    throw error;
  } finally {
    db.pragma(`busy_timeout = ${Number(previous) || 0}`);
  }
}

/** 시간 상한(spec 19.4): 소리 길이 × MEMENTO_STT_TIME_FACTOR + 120초. 실행기, 되찾기, wipe_memory 가 이 하나를 쓴다 */
export function defaultTimeLimitMs(job: Pick<TranscriptionJobRow, 'duration_ms'>): number {
  return job.duration_ms * mementoConfig.sttTimeFactor + 120_000;
}

export interface TranscriptionCleanupOptions {
  now?: number;
  here?: HostMark;
  timeLimitMs?: (job: TranscriptionJobRow) => number;
  /** 이 프로세스 일꾼의 주인 표시. 일꾼이 쉬는 중에만 넘긴다: 그 주인의 기한 지난 running 행은 잃어버린 행이라 되찾는다 */
  idleOwner?: string;
}

function hasJobTable(db: Database.Database): boolean {
  return db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'attachment_transcription_job'`).get() !== undefined;
}

/** 기한이 지난 running 행 가운데 주인이 죽은 것: 자식 묶음을 끝내고 queued 로 되돌린다. 시도 상한은 다음 점유가 본다 */
function reclaimExpiredJobs(db: Database.Database, opts: TranscriptionCleanupOptions = {}): void {
  const now = opts.now ?? Date.now();
  const here = opts.here ?? hostMark();
  const timeLimitMs = opts.timeLimitMs ?? defaultTimeLimitMs;
  for (const row of listExpiredRunning(db, now)) {
    const owner = parseProcessMark(row.lease_owner);
    const liveness = row.lease_owner !== null && row.lease_owner === opts.idleOwner ? 'dead' : owner ? ownerLiveness(owner, here) : 'dead';
    if (liveness === 'alive') continue;
    if (liveness === 'foreign' && now < Date.parse(row.started_at ?? '') + timeLimitMs(row) + FOREIGN_GRACE_MS) continue;
    const child = parseProcessMark(row.child);
    if (child) terminateRecordedGroup(child, here);
    // 주인 칸 글자 그대로 비교한다(다시 만든 JSON 은 키 순서가 다를 수 있다)
    workerWrite(db, () => requeueJob(db, row.id, row.lease_owner, false));
  }
}

function cleanCancelled(db: Database.Database, root: string | null, now: number, here: HostMark): void {
  for (const row of listCancelled(db)) {
    const child = parseProcessMark(row.child);
    if (child && terminateRecordedGroup(child, here) === 'foreign' && now < (row.lease_until ?? 0) + FOREIGN_GRACE_MS) continue;
    // 파일을 먼저 지운다. 행이 먼저 사라지면 사본 이름을 알 길이 나이 조건뿐이다. 못 지웠으면 행을 남겨 다음 차례에 다시 본다
    if (root && !removeJobFiles(root, row.id)) {
      logger.warn('받아쓰기 사본을 지우지 못했습니다. <DB 폴더>/tmp/stt-spool 의 소유자와 권한(0700)을 확인하십시오', { code: 'spool_not_removable' });
      continue;
    }
    workerWrite(db, () => {
      if (readJob(db, row.id)?.state === 'cancelled') deleteJob(db, row.id);
    });
  }
}

/** 사본 폴더 항목을 행 상태와 맞춘다: done 행의 것은 지우고, 행이 없는 것은 10분 지난 것만 지운다 */
function cleanSpoolEntries(db: Database.Database, root: string, now: number): void {
  const states = jobStatesById(db);
  for (const entry of listSpoolEntries(root)) {
    const id = jobIdOfEntry(entry.name);
    const state = id ? states.get(id) : undefined;
    if (state === 'queued' || state === 'running' || state === 'cancelled') continue;
    if (state === 'done' || now - entry.mtimeMs > ROWLESS_SPOOL_AGE_MS) removeSpoolEntry(root, entry.name);
  }
}

/**
 * 되찾기 뒤 정리. 작업 표가 없는 옛 DB, 사본 폴더가 없는 DB(:memory:)에서도 던지지 않는다.
 * 같은 연결에 열린 트랜잭션이 있으면 이번 차례를 통째로 건너뛴다(다음 차례가 한다)
 */
export function runTranscriptionCleanup(db: Database.Database, opts: TranscriptionCleanupOptions = {}): void {
  if (db.inTransaction || !hasJobTable(db)) return;
  const now = opts.now ?? Date.now();
  const here = opts.here ?? hostMark();
  const root = resolveSpoolRoot(db.name);
  reclaimExpiredJobs(db, { ...opts, now, here });
  cleanCancelled(db, root, now, here);
  if (root) cleanSpoolEntries(db, root, now);
}
