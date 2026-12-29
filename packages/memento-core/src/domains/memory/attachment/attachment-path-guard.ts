/* eslint-disable security/detect-non-literal-fs-filename -- 받는 폴더 경로를 다루는 단 하나의 자리다. fs 사용은 attachment-fs-boundary.spec.ts 가 허용 파일로 한정한다. */
import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, open, realpath, stat } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { mementoConfig } from '../../../shared/config/index.js';
import { currentDbPath, isSpecialDbPath } from './attachment-db-path.js';
import { AttachmentError, AttachmentInboxUnsafeError } from './attachment-errors.js';
import { closeInboxHandle, inboxStep, type FileStep } from './attachment-inbox-lane.js';
import { hasUnsafePathChar } from './attachment-path-chars.js';
import { resolveStoreRoot } from './attachment-store.js';

const MAX_PATH_CHARS = 4096;
export const READ_CHUNK_BYTES = 64 * 1024;

export interface InboxOptions {
  /** 받는 폴더. 기본은 설정 MEMENTO_ATTACHMENT_INBOX_DIR. */
  root?: string;
  /** 파일 크기 상한(바이트). 기본은 설정 MEMENTO_ATTACHMENT_MAX_BYTES. */
  maxBytes?: number;
  /** 호출 전체 상한. 지나면 남은 파일 일을 돌리지 않는다 */
  signal?: AbortSignal;
  /** 시험 전용. 부모 검사(4단계)와 열기(5단계) 사이에 불려 그 경쟁을 시험이 재현하게 한다. */
  afterParentCheck?: () => void | Promise<void>;
}

export interface OpenedInboxAttachment {
  /** 읽기 전용 핸들. readAttachmentBytes 가 읽고 닫는다. 읽지 않으면 호출자가 닫는다. */
  handle: FileHandle;
  /** 받는 폴더 기준 정규화 경로, `/` 구분. origin_source.attachments[].path 에 저장하는 값. */
  relPath: string;
  size: number;
}

export type InboxFileState = 'present' | 'missing' | 'changed';

/** 줄에 서지 않고 바로 돌린다. 제 줄(attachment-probe-lane.ts)이 따로 있는 위치 조회만 쓴다 */
const directStep: FileStep = (op) => op();

function errnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function notAllowed(): AttachmentError {
  return new AttachmentError('attachment_path_not_allowed');
}

function mapFsError(error: unknown): AttachmentError {
  if (error instanceof AttachmentError) return error;
  switch (errnoCode(error)) {
    case 'ENOENT':
    case 'ENOTDIR':
      return new AttachmentError('attachment_not_found');
    case 'EACCES':
    case 'EPERM':
      return new AttachmentError('attachment_unreadable');
    case 'ELOOP':
    case 'EMLINK':
    case 'ENAMETOOLONG':
    case 'EINVAL':
      return notAllowed();
    default:
      return new AttachmentError('attachment_conversion_failed');
  }
}

function isInside(root: string, candidate: string): boolean {
  if (candidate === root) return true;
  return candidate.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/**
 * 받는 폴더의 realpath 를 구한다. 운영자 설정이라 링크여도 믿는다. 기동 때 없던 폴더를 나중에 만들거나 바꿔도
 * 기동 검사와 같은 검사를 거치도록 캐시하지 않고 부를 때마다 확인한다(realpath 와 stat 몇 번이라 싸다).
 */
async function resolveRealRoot(configuredRoot: string, step: FileStep): Promise<string> {
  let real: string;
  try {
    real = await step(() => realpath(configuredRoot));
    if (!(await step(() => stat(real))).isDirectory()) throw new AttachmentError('attachment_inbox_missing');
  } catch (error) {
    if (error instanceof AttachmentError) throw error;
    const code = errnoCode(error);
    throw code === 'EACCES' || code === 'EPERM'
      ? new AttachmentError('attachment_unreadable')
      : new AttachmentError('attachment_inbox_missing');
  }
  const unsafe = await inboxSafetyVerdict(real, step);
  if (unsafe) {
    if (!warnedUnsafe.has(unsafe)) {
      warnedUnsafe.add(unsafe);
      process.stderr.write(`[CONFIG WARN] ${unsafe}\n`);
    }
    throw new AttachmentError('attachment_inbox_missing');
  }
  return real;
}

/** 조회 한 번에 첨부 여럿을 볼 때 같은 검사를 되풀이하지 않게 받는 폴더 realpath 마다 5초 동안 판정을 둔다 */
const SAFETY_VERDICT_MS = 5000;
const safetyVerdicts = new Map<string, { at: number; unsafe: string | null }>();
const warnedUnsafe = new Set<string>();

async function inboxSafetyVerdict(real: string, step: FileStep): Promise<string | null> {
  const cached = safetyVerdicts.get(real);
  if (cached && Date.now() - cached.at < SAFETY_VERDICT_MS) return cached.unsafe;
  let unsafe: string | null = null;
  try {
    await assertAttachmentInboxSafe({ enabled: true, inboxDir: real, staticRoot: bootStaticRoot }, step);
  } catch (error) {
    if (!(error instanceof AttachmentInboxUnsafeError)) throw error;
    unsafe = error.message;
  }
  safetyVerdicts.set(real, { at: Date.now(), unsafe });
  return unsafe;
}

/**
 * 받는 폴더에서 부모 폴더까지 한 칸씩 내려가며 realpath 를 구한다. 링크를 만나면 그 끝이 받는 폴더 안인지 보고,
 * 밖이거나 풀리지 않으면(끊긴 링크, 권한 없음) 모두 attachment_path_not_allowed 다. 링크 너머 밖의 있고 없음이나
 * 권한이 응답 코드로 드러나지 않게 하려는 것이다. 받는 폴더 안의 실제 폴더에서 난 ENOENT, EACCES 만 그대로 알린다.
 */
async function resolveParentInside(realRoot: string, relDir: string, step: FileStep): Promise<string> {
  let current = realRoot;
  for (const part of relDir === '.' ? [] : relDir.split(path.sep)) {
    const next = path.join(current, part);
    const st = await step(() => lstat(next));
    if (st.isSymbolicLink()) {
      const target = await step(() => realpath(next)).catch((error: unknown) => {
        // 줄이 포기한 것은 경로가 틀린 것이 아니다
        throw error instanceof AttachmentError ? error : notAllowed();
      });
      if (!isInside(realRoot, target) || !(await step(() => stat(target))).isDirectory()) throw notAllowed();
      current = target;
    } else if (st.isDirectory()) {
      current = next;
    } else {
      throw new AttachmentError('attachment_not_found');
    }
  }
  return current;
}

/** 파일 시스템을 건드리지 않고 받는 폴더 기준 상대 경로를 구한다. 설정 뿌리와 그 realpath 둘 다 접두로 받는다. */
function relativeInsideRoot(rawPath: string, configuredRoot: string, realRoot: string): string {
  if (typeof rawPath !== 'string' || rawPath === '' || rawPath.length > MAX_PATH_CHARS || hasUnsafePathChar(rawPath)) {
    throw notAllowed();
  }
  const candidate = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(configuredRoot, rawPath);
  for (const prefix of new Set([configuredRoot, realRoot])) {
    if (candidate !== prefix && isInside(prefix, candidate)) {
      return path.relative(prefix, candidate);
    }
  }
  throw notAllowed();
}

/**
 * 모든 첨부 경로가 거치는 유일한 입구(spec 5.2 의 2 에서 7 단계). 성공하면 8 단계의 핸들을 돌려준다.
 * 이후 읽기는 이 핸들로만 한다. 파일 일은 하나씩 줄에 서고, 폴더가 멈추면 attachment_inbox_not_responding 이다.
 */
export async function openInboxAttachment(rawPath: string, opts: InboxOptions = {}): Promise<OpenedInboxAttachment> {
  if (process.platform === 'win32') throw new AttachmentError('attachment_platform_unsupported');
  const configuredRoot = path.resolve(opts.root ?? mementoConfig.attachmentInboxDir);
  const maxBytes = opts.maxBytes ?? mementoConfig.attachmentMaxBytes;
  const step: FileStep = (op, late) => inboxStep(op, late, opts.signal);
  const realRoot = await resolveRealRoot(configuredRoot, step);
  const rel = relativeInsideRoot(rawPath, configuredRoot, realRoot);
  const parent = path.dirname(path.join(realRoot, rel));
  const base = path.basename(rel);

  let parentReal: string;
  let filePath: string;
  try {
    parentReal = await resolveParentInside(realRoot, path.dirname(rel), step);
    filePath = path.join(parentReal, base);
    if (!(await step(() => lstat(filePath))).isFile()) throw notAllowed();
  } catch (error) {
    throw mapFsError(error);
  }

  await opts.afterParentCheck?.();

  let handle: FileHandle;
  try {
    handle = await step(() => open(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK), closeInboxHandle);
  } catch (error) {
    throw mapFsError(error);
  }
  try {
    const opened = await step(() => handle.stat({ bigint: true }));
    if (!opened.isFile() || opened.nlink !== 1n) throw notAllowed();
    if (opened.size > BigInt(maxBytes)) throw new AttachmentError('attachment_too_large', { limit: 'bytes' });
    if ((await step(() => realpath(parent))) !== parentReal) throw notAllowed();
    const onDisk = await step(() => lstat(filePath, { bigint: true }));
    if (!onDisk.isFile() || onDisk.dev !== opened.dev || onDisk.ino !== opened.ino) throw notAllowed();
    return { handle, relPath: rel.split(path.sep).join('/'), size: Number(opened.size) };
  } catch (error) {
    closeInboxHandle(handle);
    throw mapFsError(error);
  }
}

/** 받는 폴더의 핸들에서 chunk 를 채울 만큼 한 번 읽는다 */
async function readInboxChunk(handle: FileHandle, chunk: Buffer, position: number | null, signal?: AbortSignal): Promise<number> {
  return (await inboxStep(() => handle.read(chunk, 0, chunk.length, position), undefined, signal)).bytesRead;
}

/**
 * 핸들을 끝까지 흘려 읽으며 sha256 을 계산한다. 상한을 넘기는 순간 멈추고, 끝나면 핸들을 닫는다.
 * 열 때 잰 크기만큼 한 벌만 잡고 그 안에 바로 읽는다(조각을 모아 다시 잇는 두 벌 복사를 하지 않는다).
 */
export async function readAttachmentBytes(
  handle: FileHandle,
  maxBytes: number = mementoConfig.attachmentMaxBytes,
  signal?: AbortSignal,
): Promise<{ bytes: Buffer; sha256: string }> {
  const hash = createHash('sha256');
  let total = 0;
  let buffer: Buffer;
  try {
    const expected = Number((await inboxStep(() => handle.stat(), undefined, signal)).size);
    buffer = Buffer.allocUnsafe(Math.min(Math.max(expected, 0), maxBytes) + 1);
    for (;;) {
      if (total === buffer.length) throw new AttachmentError('attachment_too_large', { limit: 'bytes' });
      const bytesRead = await readInboxChunk(handle, buffer.subarray(total, total + READ_CHUNK_BYTES), null, signal);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(total, total + bytesRead));
      total += bytesRead;
      if (total > maxBytes) throw new AttachmentError('attachment_too_large', { limit: 'bytes' });
    }
  } catch (error) {
    throw mapFsError(error);
  } finally {
    closeInboxHandle(handle);
  }
  return { bytes: buffer.subarray(0, total), sha256: hash.digest('hex') };
}

/** 갈래(그림, PDF, 소리)를 고를 앞 바이트. 위치를 지정해 읽어 뒤의 흘려 읽기 위치를 옮기지 않는다. 핸들은 닫지 않는다 */
export async function readAttachmentHead(handle: FileHandle, signal?: AbortSignal): Promise<Uint8Array> {
  const buffer = Buffer.alloc(16);
  try {
    const bytesRead = await readInboxChunk(handle, buffer, 0, signal);
    return buffer.subarray(0, bytesRead);
  } catch (error) {
    throw mapFsError(error);
  }
}

/** 연 파일의 sha256 만 센다. 위치를 지정해 읽어 뒤의 흘려 읽기 위치를 옮기지 않고, 핸들은 닫지 않는다. 열 때 잰 크기까지만 읽는다 */
export async function hashOpenedAttachment(opened: Pick<OpenedInboxAttachment, 'handle' | 'size'>, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  const buffer = Buffer.alloc(READ_CHUNK_BYTES);
  let position = 0;
  try {
    while (position < opened.size) {
      const bytesRead = await readInboxChunk(opened.handle, buffer.subarray(0, opened.size - position), position, signal);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
  } catch (error) {
    throw mapFsError(error);
  }
  return hash.digest('hex');
}

/**
 * 조회 때 쓰는 가벼운 상태 판정(spec 9.2). 열지 않고 열기 전 검사까지만 한다.
 * 받는 폴더 밖이거나 링크이거나 일반 파일이 아니면 모두 missing 이고, 밖의 파일을 lstat 하지 않는다.
 */
export async function probeInboxFile(
  relPath: string,
  expectedSize: number,
  opts: Pick<InboxOptions, 'root'> = {},
): Promise<InboxFileState> {
  if (process.platform === 'win32') return 'missing';
  try {
    const configuredRoot = path.resolve(opts.root ?? mementoConfig.attachmentInboxDir);
    if (path.isAbsolute(relPath)) return 'missing';
    const realRoot = await resolveRealRoot(configuredRoot, directStep);
    const rel = relativeInsideRoot(relPath, realRoot, realRoot);
    const parentReal = await resolveParentInside(realRoot, path.dirname(rel), directStep);
    const st = await lstat(path.join(parentReal, path.basename(rel)));
    if (!st.isFile() || st.nlink !== 1) return 'missing';
    return st.size === expectedSize ? 'present' : 'changed';
  } catch {
    return 'missing';
  }
}

/** 파일에 닿지 않고 적힌 경로끼리만 견준다. 응답 없는 폴더를 두고 기동하기 전에, 이름만으로 드러나는 겹침을 가린다 */
export const namesOnlyStep: FileStep = () => Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

/** 기동 검사가 받은 정적 경로. 첫 첨부 때 같은 검사를 다시 할 때 쓴다 */
let bootStaticRoot: string | undefined;

/** DB 폴더 옆에 서버가 쓰는 폴더. 받는 폴더가 이것을 품거나 이 안에 들면 백업 사본, 로그, 다른 변환의 임시 입력이 첨부로 읽힌다. 보관 폴더가 그러면 임시 폴더 정리가 복사본을 지운다 */
const DB_SIBLING_DIRS = ['backups', 'logs', 'quarantine', 'tmp'] as const;

export interface InboxSafetyInput {
  enabled?: boolean;
  inboxDir?: string;
  dbPath?: string;
  diagnosticsLogDir?: string;
  /** 대시보드 정적 경로. 서버 쪽이 resolveStaticRoot() 값을 넘긴다. */
  staticRoot?: string;
  /** 복사본 보관 폴더. 기본은 보관을 켰을 때의 자리이고, 보관을 끈 설치는 보지 않는다. */
  storeDir?: string | null;
}

/** 아직 없는 경로도 있는 가장 가까운 조상의 realpath 에 남은 이름을 붙여 비교할 수 있게 한다. */
async function canonicalize(target: string, step: FileStep): Promise<string> {
  const original = path.resolve(target);
  const tail: string[] = [];
  let current = original;
  for (;;) {
    try {
      return path.join(await step(() => realpath(current)), ...tail.reverse());
    } catch (error) {
      if (error instanceof AttachmentError) throw error;
      const code = errnoCode(error);
      const parent = path.dirname(current);
      if ((code !== 'ENOENT' && code !== 'ENOTDIR') || parent === current) return original;
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * 복사본 보관 폴더가 받는 폴더나 서버가 쓰는 폴더(DB_SIBLING_DIRS)와 겹치거나(어느 쪽이 품든) 정적 경로 안에 들면 그 까닭, 아니면 null (spec 10.3).
 * 기동 검사는 이것으로 멈추고, 정리는 지우기 전에 같은 검사를 한다. 정리는 stepFor 로 폴더마다 다른 줄에 세운다. 첨부를 끈 설치는 기동 검사가 돌지 않아 정적 경로를 환경 변수에서 읽는다
 */
export async function attachmentStoreConflict(input: { storeDir: string; dbPath: string; inboxDir?: string; staticRoot?: string }, stepFor: (folder: 'inbox' | 'store' | 'other') => FileStep = () => inboxStep): Promise<string | null> {
  const store = await canonicalize(input.storeDir, stepFor('store'));
  const inbox = await canonicalize(input.inboxDir ?? mementoConfig.attachmentInboxDir, stepFor('inbox'));
  if (isInside(inbox, store) || isInside(store, inbox)) {
    return `복사본 보관 폴더(MEMENTO_ATTACHMENT_STORE_DIR=${store})와 첨부 받는 폴더(MEMENTO_ATTACHMENT_INBOX_DIR=${inbox})가 겹칩니다. 둘을 떼어 놓으십시오.`;
  }
  for (const name of DB_SIBLING_DIRS) {
    const sibling = await canonicalize(path.join(path.dirname(path.resolve(input.dbPath)), name), stepFor('other'));
    if (isInside(store, sibling) || isInside(sibling, store)) {
      return `복사본 보관 폴더(MEMENTO_ATTACHMENT_STORE_DIR=${store})가 DB 폴더의 ${name} 폴더(${sibling})를 품거나 그 안에 있습니다. 보관 폴더를 다른 곳으로 옮기십시오.`;
    }
  }
  const staticRoot = input.staticRoot ?? bootStaticRoot ?? process.env.MEMENTO_STATIC_ROOT?.trim();
  if (staticRoot && isInside(await canonicalize(staticRoot, stepFor('other')), store)) {
    return `복사본 보관 폴더(MEMENTO_ATTACHMENT_STORE_DIR=${store})가 정적 경로(MEMENTO_STATIC_ROOT) 안에 있습니다. 보관 폴더를 다른 곳으로 옮기십시오.`;
  }
  return null;
}

/**
 * 기동 검사(spec 5.1). 기능이 꺼져 있으면 아무것도 하지 않는다.
 * 받는 폴더가 없는 것은 허용한다(첫 첨부 때 attachment_inbox_missing). 있는데 폴더가 아니거나,
 * DB 파일, 진단 로그 폴더, 정적 경로를 품거나, 정적 경로 안에 있으면 기동을 멈춘다. DB 폴더 안에 두는 것은 괜찮다.
 * 폴더가 응답하지 않으면 안전한지 모르는 것이라 AttachmentInboxUnsafeError 가 아니라 AttachmentError 를 던진다.
 */
export async function assertAttachmentInboxSafe(input: InboxSafetyInput = {}, step: FileStep = inboxStep): Promise<void> {
  if (!(input.enabled ?? mementoConfig.attachmentsEnabled)) return;
  if (input.staticRoot !== undefined) bootStaticRoot = input.staticRoot;
  const inbox = await canonicalize(input.inboxDir ?? mementoConfig.attachmentInboxDir, step);
  try {
    if (!(await step(() => stat(inbox))).isDirectory()) {
      throw new AttachmentInboxUnsafeError(`MEMENTO_ATTACHMENT_INBOX_DIR 가 폴더가 아닙니다: ${inbox}`);
    }
  } catch (error) {
    if (error instanceof AttachmentInboxUnsafeError || error instanceof AttachmentError) throw error;
    if (errnoCode(error) !== 'ENOENT' && errnoCode(error) !== 'ENOTDIR') {
      throw new AttachmentInboxUnsafeError(`MEMENTO_ATTACHMENT_INBOX_DIR 를 읽지 못했습니다: ${inbox}`);
    }
  }
  const dbPath = input.dbPath ?? currentDbPath();
  const contained: Array<[label: string, value: string | undefined]> = [
    ['DB 파일', dbPath],
    ['DIAGNOSTICS_LOG_DIR', input.diagnosticsLogDir ?? mementoConfig.diagnosticsLogDir],
    ['MEMENTO_STATIC_ROOT', input.staticRoot],
  ];
  for (const [label, value] of contained) {
    if (!value || isSpecialDbPath(value)) continue;
    const other = await canonicalize(value, step);
    if (isInside(inbox, other)) {
      throw new AttachmentInboxUnsafeError(
        `첨부 받는 폴더(MEMENTO_ATTACHMENT_INBOX_DIR=${inbox})가 ${label}(${other})를 품고 있습니다. 받는 폴더를 다른 곳으로 옮기십시오.`,
      );
    }
  }
  if (!isSpecialDbPath(dbPath)) {
    for (const name of DB_SIBLING_DIRS) {
      const sibling = await canonicalize(path.join(path.dirname(path.resolve(dbPath)), name), step);
      if (isInside(inbox, sibling) || isInside(sibling, inbox)) {
        throw new AttachmentInboxUnsafeError(
          `첨부 받는 폴더(MEMENTO_ATTACHMENT_INBOX_DIR=${inbox})가 DB 폴더의 ${name} 폴더(${sibling})를 품거나 그 안에 있습니다. 받는 폴더를 다른 곳으로 옮기십시오.`,
        );
      }
    }
  }
  const storeDir = input.storeDir !== undefined ? input.storeDir : mementoConfig.attachmentStoreMaxBytes > 0 ? resolveStoreRoot(dbPath) : null;
  const conflict = storeDir ? await attachmentStoreConflict({ storeDir, dbPath, inboxDir: inbox, staticRoot: input.staticRoot }, () => step) : null;
  if (conflict) throw new AttachmentInboxUnsafeError(conflict);
  if (input.staticRoot && isInside(await canonicalize(input.staticRoot, step), inbox)) {
    throw new AttachmentInboxUnsafeError(
      `첨부 받는 폴더(MEMENTO_ATTACHMENT_INBOX_DIR=${inbox})가 정적 경로(MEMENTO_STATIC_ROOT) 안에 있습니다. 받는 폴더를 다른 곳으로 옮기십시오.`,
    );
  }
}
