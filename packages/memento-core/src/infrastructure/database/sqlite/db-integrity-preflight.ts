/* eslint-disable security/detect-non-literal-fs-filename -- DB·백업 경로는 env 설정과 운영자 스크립트 인자에서 온다. HTTP·MCP 입력이 닿지 않는다. */
import { capTimerMs } from '../../../shared/utils/timer-delay.js';
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { inspect } from 'node:util';
import { Worker } from 'node:worker_threads';
import fs from 'fs';
import { basename, dirname, extname, join } from 'path';
import { PIIMasker } from '../../../shared/utils/pii-masker.js';
import { logger } from '../../../shared/utils/logger.js';
import { ensureBackupDir } from '../../../shared/utils/backup-file-mode.js';

const CORRUPTION_SIGNAL_PATTERNS = [
  'malformed',
  'not a database',
  'database disk image is malformed',
  'file is not a database',
  'file is encrypted',
  'file is encrypted or is not a database',
];

function shouldSkipPreflight(dbPath: string): boolean {
  return dbPath === ':memory:' || dbPath.startsWith('file:') || !fs.existsSync(dbPath);
}

function extractPragmaMessages(rows: Array<Record<string, unknown>>): string[] {
  return rows
    .map((row) => Object.values(row)[0])
    .filter((value): value is string => typeof value === 'string');
}

function runCheck(db: Database.Database, pragmaName: 'quick_check' | 'integrity_check'): string[] {
  const rows = db.prepare(`PRAGMA ${pragmaName}`).all() as Array<Record<string, unknown>>;
  return extractPragmaMessages(rows);
}

function formatTimestamp(date: Date): string {
  return date.toISOString().replace(/[:.]/g, '-');
}

function buildQuarantinePath(dbPath: string, now: Date): string {
  const dbDir = dirname(dbPath);
  const quarantineDir = join(dbDir, 'quarantine');
  const ext = extname(dbPath);
  const baseName = basename(dbPath, ext || undefined);
  return join(quarantineDir, `${baseName}-corrupt-${formatTimestamp(now)}${ext || '.db'}`);
}

/**
 * 격리 스냅샷 보존 개수 (#849). 초과분은 오래된 것부터 지운다.
 */
const QUARANTINE_RETENTION_COUNT = 5;

function hashFile(path: string): string | null {
  try {
    return createHash('sha256').update(fs.readFileSync(path)).digest('hex');
  } catch {
    return null;
  }
}

function listQuarantineSnapshots(
  dbPath: string
): Array<{ path: string; size: number; mtimeMs: number }> {
  const quarantineDir = join(dirname(dbPath), 'quarantine');
  if (!fs.existsSync(quarantineDir)) {
    return [];
  }
  const ext = extname(dbPath) || '.db';
  const prefix = `${basename(dbPath, extname(dbPath) || undefined)}-corrupt-`;
  const found: Array<{ path: string; size: number; mtimeMs: number }> = [];

  let entries: string[];
  try {
    entries = fs.readdirSync(quarantineDir);
  } catch {
    return [];
  }

  for (const entry of entries) {
    if (!entry.startsWith(prefix) || !entry.endsWith(ext)) {
      continue;
    }
    const fullPath = join(quarantineDir, entry);
    try {
      const stat = fs.statSync(fullPath);
      if (stat.isFile()) {
        found.push({ path: fullPath, size: stat.size, mtimeMs: stat.mtimeMs });
      }
    } catch {
      continue;
    }
  }

  return found.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/**
 * 이미 같은 내용이 격리돼 있으면 그 경로를 돌려준다 (#849).
 *
 * 기존 구현은 15분 창 안에서만 중복을 걸렀는데, 손상 DB 재시도가 그 간격을 넘기면
 * 같은 파일이 계속 새로 쌓였다. 실측(2026-09-05)에서 39개 중 고유 파일은 2종뿐이었고
 * 68.7MB짜리가 29벌 남아 3.2GB를 차지했다. 시간 대신 내용 해시로 판정한다.
 */
function findDuplicateQuarantineSnapshot(dbPath: string): string | null {
  let sourceStat: fs.Stats;
  try {
    sourceStat = fs.statSync(dbPath);
  } catch {
    return null;
  }

  // 해시는 크기가 같은 후보에만 계산한다.
  const sameSize = listQuarantineSnapshots(dbPath).filter(
    entry => entry.size === sourceStat.size
  );
  if (sameSize.length === 0) {
    return null;
  }

  const sourceHash = hashFile(dbPath);
  if (sourceHash === null) {
    return null;
  }

  for (const candidate of sameSize) {
    if (hashFile(candidate.path) === sourceHash) {
      return candidate.path;
    }
  }

  return null;
}

/** 보존 개수를 넘긴 오래된 격리 스냅샷을 지운다 (#849). */
function pruneQuarantineSnapshots(dbPath: string, keepCount: number): void {
  if (keepCount <= 0) {
    return;
  }
  for (const stale of listQuarantineSnapshots(dbPath).slice(keepCount)) {
    try {
      fs.unlinkSync(stale.path);
    } catch (error) {
      logger.warn('격리 스냅샷 정리 실패', {
        path: PIIMasker.mask(stale.path).masked,
        error: maskError(error).message,
      });
    }
  }
}

function quarantineDatabaseFile(dbPath: string, now: Date): string {
  const existing = findDuplicateQuarantineSnapshot(dbPath);
  if (existing) {
    return existing;
  }
  const quarantinePath = buildQuarantinePath(dbPath, now);
  // 격리 사본에도 기억이 모두 든다. 새 격리 폴더는 DB 폴더보다 넓지 않게 만든다(copyFileSync 는 파일 권한을 원본과 같게 한다).
  ensureBackupDir(dirname(quarantinePath), dirname(dbPath));
  fs.copyFileSync(dbPath, quarantinePath);
  pruneQuarantineSnapshots(dbPath, QUARANTINE_RETENTION_COUNT);
  return quarantinePath;
}

function maskError(error: unknown): { message: string; name: string } {
  return error instanceof Error
    ? PIIMasker.maskError(error)
    : { message: String(error), name: 'Error' };
}

function isOkResult(messages: string[]): boolean {
  return messages.length === 1 && messages[0] === 'ok';
}

function looksLikeCorruption(messages: string[]): boolean {
  const combined = messages.join(' ').toLowerCase();
  return CORRUPTION_SIGNAL_PATTERNS.some((pattern) => combined.includes(pattern));
}

/** 한 검사의 결과. 실행이 실패하면 errored 이고 messages 에 가린 실패 문구가 들어간다. */
interface CheckOutcome {
  readonly messages: string[];
  readonly errored: boolean;
}

type CheckPragma = 'quick_check' | 'integrity_check';

function failedOutcome(pragma: CheckPragma, error: unknown): CheckOutcome {
  return { messages: [`${pragma} execution failed: ${maskError(error).message}`], errored: true };
}

function runCheckInline(dbPath: string, pragma: CheckPragma): CheckOutcome {
  try {
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      return { messages: runCheck(db, pragma), errored: false };
    } finally {
      db.close();
    }
  } catch (error) {
    return failedOutcome(pragma, error);
  }
}

export function runDatabaseIntegrityPreflight(dbPath: string, now: Date = new Date()): void {
  if (shouldSkipPreflight(dbPath)) {
    return;
  }
  const quick = runCheckInline(dbPath, 'quick_check');
  if (!quick.errored && isOkResult(quick.messages)) {
    return;
  }
  concludeFailedPreflight(dbPath, now, quick, runCheckInline(dbPath, 'integrity_check'));
}

/** quick_check 가 ok 가 아닐 때의 판정. 손상이면 격리 사본을 남기고, 아니면 접근 실패로 멈춘다. 늘 던진다. */
function concludeFailedPreflight(dbPath: string, now: Date, quick: CheckOutcome, integrity: CheckOutcome): never {
  const quickCheckMessages = quick.messages;
  const integrityCheckMessages = integrity.messages;
  const detectedCorruption =
    (!quick.errored && !isOkResult(quickCheckMessages)) ||
    (!integrity.errored && integrityCheckMessages.length > 0 && !isOkResult(integrityCheckMessages)) ||
    looksLikeCorruption(quickCheckMessages) ||
    looksLikeCorruption(integrityCheckMessages);

  if (!detectedCorruption) {
    logger.error('❌ DB integrity preflight could not verify database accessibility', {
      dbPath,
      quickCheckMessages,
      integrityCheckMessages,
    });
    throw new Error(`데이터베이스 사전 검사 실패: ${quickCheckMessages.join('; ')}`);
  }

  let quarantinePath: string;
  try {
    quarantinePath = quarantineDatabaseFile(dbPath, now);
  } catch (error) {
    const maskedError = maskError(error);
    logger.error('❌ DB quarantine snapshot 생성 실패', {
      dbPath,
      error: maskedError.message,
      errorName: maskedError.name,
    });
    // eslint-disable-next-line preserve-caught-error -- the message is masked; a raw cause would expose unmasked PII
    throw new Error(`데이터베이스 무결성 사전 검사 실패 및 quarantine 복사 실패: ${maskedError.message}`);
  }

  logger.error('❌ DB integrity preflight failed; startup aborted', {
    dbPath,
    quarantinePath,
    quickCheckMessages,
    integrityCheckMessages,
  });

  throw new Error(
    `데이터베이스 무결성 사전 검사 실패: ${quickCheckMessages.join('; ')} | quarantine=${quarantinePath}`
  );
}

/**
 * 판정에 쓰는 검사(quick_check, ok 가 아니면 integrity_check)를 다른 스레드에서 돌린다. 읽기 전용 연결이라 DB 를 바꾸지 않는다.
 * 손상 DB 의 SQL 오류도 여기서 문구로 받아 오므로, 판정 때문에 메인 스레드가 검사를 다시 돌 일이 없다.
 * 워커 코드는 data URL 모듈이라 실행 위치의 package.json 이 type 을 module 로 하든 않든 언제나 ESM 으로 돈다.
 * (문자열 eval 워커는 cwd 의 package.json 에 따라 CJS 나 ESM 이 달라져 `require` 가 있다 없다 한다.)
 * better-sqlite3 는 메인 쪽에서 찾은 절대 경로로 불러와 번들 위치(dist, npm 설치본)와 상관없이 같은 모듈을 쓴다.
 */
const INTEGRITY_CHECK_WORKER = `
import { createRequire } from 'node:module';
import { parentPort, workerData } from 'node:worker_threads';
const Database = createRequire(workerData.sqlitePath)(workerData.sqlitePath);
const run = (pragma) => {
  try {
    const db = new Database(workerData.dbPath, { readonly: true, fileMustExist: true });
    try {
      return { messages: db.prepare('PRAGMA ' + pragma).all().map((row) => Object.values(row)[0]) };
    } finally {
      db.close();
    }
  } catch (error) {
    return { error: String((error && error.message) || error) };
  }
};
const quick = run('quick_check');
const ok = !quick.error && quick.messages.length === 1 && quick.messages[0] === 'ok';
parentPort.postMessage({ quick, integrity: ok ? null : run('integrity_check') });
`;

/** 워커가 돌려주는 검사 결과. 실행 실패는 error 에 원문이 온다(메인에서 가린다). */
interface WorkerCheck {
  readonly messages?: unknown[];
  readonly error?: string;
}

export interface WorkerCheckReport {
  readonly quick: WorkerCheck;
  readonly integrity: WorkerCheck | null;
}

function outcomeOf(pragma: CheckPragma, check: WorkerCheck): CheckOutcome {
  if (typeof check.error === 'string') return failedOutcome(pragma, new Error(check.error));
  return { messages: (check.messages ?? []).filter((value): value is string => typeof value === 'string'), errored: false };
}

function workerFailureMessage(error: unknown): string {
  // 워커가 던진 오류는 다른 realm 의 객체라 instanceof Error 가 거짓일 수 있다.
  const message = (error as { message?: unknown } | null)?.message;
  return maskError(new Error(typeof message === 'string' ? message : inspect(error, { depth: 1 }))).message;
}

/**
 * 다른 스레드 검사의 시간 제한 기본값. 운영 DB 사본(305MB)의 찬 기동 검사가 2.5초(약 120MB/s)였다.
 * 60초면 그 속도로 약 7GB, 느린 디스크(50MB/s)로 약 3GB 까지 끝난다. 더 큰 DB 는 MEMENTO_DB_PRECHECK_TIMEOUT_MS 로 늘린다.
 */
export const DEFAULT_PRECHECK_TIMEOUT_MS = 60_000;

export function resolvePrecheckTimeoutMs(raw: string | undefined = process.env.MEMENTO_DB_PRECHECK_TIMEOUT_MS): number {
  const value = Number(raw);
  return Number.isInteger(value) && value > 0
    ? capTimerMs(value, 'MEMENTO_DB_PRECHECK_TIMEOUT_MS')
    : DEFAULT_PRECHECK_TIMEOUT_MS;
}

class PrecheckTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`quick_check did not finish within ${timeoutMs}ms`);
    this.name = 'PrecheckTimeoutError';
  }
}

function checkInWorker(dbPath: string, timeoutMs: number): Promise<WorkerCheckReport> {
  return new Promise((resolve, reject) => {
    const sqlitePath = createRequire(import.meta.url).resolve('better-sqlite3');
    const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(INTEGRITY_CHECK_WORKER)}`), {
      workerData: { dbPath, sqlitePath },
    });
    const timer = setTimeout(() => {
      reject(new PrecheckTimeoutError(timeoutMs));
      // 네이티브 검사 호출은 terminate 로 바로 멈추지 않는다. 남은 워커가 프로세스 종료를 붙잡지 않게 놓아 준다.
      worker.unref();
      void worker.terminate();
    }, timeoutMs);
    const settle = <T>(fn: (value: T) => void) => (value: T) => {
      clearTimeout(timer);
      fn(value);
    };
    worker.once('message', settle(resolve));
    worker.once('error', settle(reject));
    worker.once('exit', settle((code: number) => reject(new Error(`integrity check worker exited with code ${code}`))));
  });
}

function precheckTimeoutMessage(dbPath: string, timeoutMs: number): string {
  const limit = timeoutMs >= 1000 ? `${Math.round(timeoutMs / 100) / 10}초` : `${timeoutMs}밀리초`;
  return (
    `데이터베이스 무결성 사전 검사가 ${limit} 안에 끝나지 않아 DB 를 열지 않고 시작을 멈췄습니다. ` +
    `디스크가 느리거나 멈췄는지 확인하고, 서버를 끈 채 직접 검사하세요: sqlite3 "${dbPath}" "PRAGMA quick_check;". ` +
    `결과가 ok 이고 DB 가 커서 오래 걸린 것이면 MEMENTO_DB_PRECHECK_TIMEOUT_MS(밀리초)로 제한을 늘리세요.`
  );
}

/**
 * {@link runDatabaseIntegrityPreflight} 와 같은 판정을 내리되 검사를 다른 스레드에서 돌려 이벤트 루프를 막지 않는다 (#1913).
 * quick_check 가 ok 면 끝이다. 아니면 워커가 함께 돌린 integrity_check 결과로 동기 경로와 같은 판정과 격리를 한다.
 * 호출자는 이 Promise 가 끝난 뒤에만 DB 를 열어야 한다.
 * 검사가 timeoutMs 안에 끝나지 않으면 워커를 놓고 오류로 멈춘다. 같은 자리에서 다시 멈출 동기 재검사는 하지 않고,
 * 검사 없이 DB 를 여는 길도 없다. 워커 자체를 띄우지 못한 경우에만 동기 검사로 판정한다.
 */
export async function runDatabaseIntegrityPreflightOffThread(
  dbPath: string,
  now: Date = new Date(),
  check: (dbPath: string, timeoutMs: number) => Promise<WorkerCheckReport> = checkInWorker,
  timeoutMs: number = resolvePrecheckTimeoutMs()
): Promise<void> {
  if (shouldSkipPreflight(dbPath)) {
    return;
  }
  let report: WorkerCheckReport;
  try {
    report = await check(dbPath, timeoutMs);
  } catch (error) {
    if (error instanceof PrecheckTimeoutError) {
      logger.error('❌ DB integrity preflight timed out; startup aborted', { dbPath, timeoutMs });
      throw new Error(precheckTimeoutMessage(dbPath, timeoutMs), { cause: error });
    }
    // 워커를 띄우지 못한 실패는 통과 근거가 아니다. 동기 검사가 다시 판정한다. 기동이 느려지므로 흔적은 남긴다.
    logger.warn('DB integrity check worker failed; running the inline check', { error: workerFailureMessage(error) });
    runDatabaseIntegrityPreflight(dbPath, now);
    return;
  }
  const quick = outcomeOf('quick_check', report.quick);
  if (!quick.errored && isOkResult(quick.messages)) {
    return;
  }
  const integrity = report.integrity
    ? outcomeOf('integrity_check', report.integrity)
    : runCheckInline(dbPath, 'integrity_check');
  concludeFailedPreflight(dbPath, now, quick, integrity);
}
