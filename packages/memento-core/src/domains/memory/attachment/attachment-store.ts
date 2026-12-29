/* eslint-disable security/detect-non-literal-fs-filename -- 복사본 보관 폴더만 다루는 자리다. fs 사용은 attachment-fs-boundary.spec.ts 가 허용 파일로 한정한다. */
/**
 * 복사본 보관 폴더 (#1937 단계 3, spec 10.3, 10.5). 받는 폴더의 원본은 이 모듈이 열지도 지우지도 않는다.
 * 보관 폴더(root) 아래에 DB 마다 하위 폴더(dir)를 둔다. 파일을 지우는 자리를 두 DB 가 함께 쓰지 않는다.
 * 만지는 이름은 넷뿐이다: `<하위 폴더>/<sha256 앞 두 글자>/<sha256>.<확장자>`, `<하위 폴더>/.memento-store`(표지), `tmp/<uuid>.part`, 그 폴더들.
 * 이름 바꾸기, 되돌리기, 지우기, 표지 쓰기는 동기이고 쓰기 트랜잭션 안에서만 한다. 보관과 정리의 경쟁을 DB 쓰기 잠금 하나로 막는다.
 * 트랜잭션 밖의 임시 파일 일은 copyStep 의 줄에 세워, 디스크가 멈춰도 호출 전체 상한에서 끊는다.
 */
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants as fsConstants, fstatSync, fsyncSync, lstatSync, openSync, readdirSync, readSync, realpathSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { access, lstat, open, stat, statfs, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { mementoConfig } from '../../../shared/config/index.js';
import { STORED_COPY_EXTENSIONS } from '../../../shared/utils/stored-copy-name.js';
import { isSpecialDbPath } from './attachment-db-path.js';
import { AttachmentError } from './attachment-errors.js';
import { copyCleanup, copyStep } from './attachment-inbox-lane.js';
import { ensureOwnedDir, isOwnedDir, narrowOwnedDir } from './attachment-owned-dir.js';
import { hasStoreTable, insertStoredRow, storedFolders, storedMediaTypeOf, storeIdOf, type StoredCopyRow } from './attachment-store-rows.js';

const MARK_NAME = '.memento-store';
const STAGE_DIR = 'tmp';
const FILE_MODE = 0o600;
const MARK_MAX_BYTES = 8192;
const SYNC_EVERY_BYTES = 64 * 1024 * 1024;
/** 복사본을 두고도 남겨야 할 디스크 여유의 최솟값. DB 파일이 더 크면 그만큼 남긴다 */
const MIN_ROOM_BYTES = 512 * 1024 * 1024;
const STAGE_NAME = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.part$/;
const SHA256 = /^[0-9a-f]{64}$/;
const STORE_FOLDER = /^[0-9a-f]{32}$/;
const SHARD_NAME = /^[0-9a-f]{2}$/;
const CREATE_NEW = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW;
const READ_PLAIN = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;

function errnoOf(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

export function toStoreError(error: unknown): AttachmentError {
  if (error instanceof AttachmentError) return error;
  const code = errnoOf(error);
  return new AttachmentError(code === 'ENOSPC' || code === 'EDQUOT' ? 'attachment_storage_full' : 'attachment_conversion_failed');
}

function realPathOf(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return target;
  }
}

/** 설정이 없으면 실제 DB 파일 옆 `attachments`. DB 폴더가 없는 지정(:memory:, file:)이면 null: 표지에 적을 자리가 없다 */
export function resolveStoreRoot(dbName: string, configured: string | undefined = mementoConfig.attachmentStoreDir): string | null {
  if (dbName === '' || isSpecialDbPath(dbName)) return null;
  return configured ? path.resolve(configured) : path.join(path.dirname(realPathOf(path.resolve(dbName))), 'attachments');
}

/** 새 첨부의 복사본을 보관하는 설정인가 */
export function isStoringEnabled(): boolean {
  return mementoConfig.attachmentsEnabled && mementoConfig.attachmentStoreMaxBytes > 0;
}

/** 이 DB 가 복사본을 가질 수 있는 자리. 메모리 DB 이거나 표가 없으면 null */
export function possibleStoreRoot(db: Database.Database): string | null {
  return hasStoreTable(db) ? resolveStoreRoot(db.name) : null;
}

function dbPathFrom(root: string, dbName: string): string {
  return path.relative(realPathOf(root), realPathOf(path.resolve(dbName)));
}

/**
 * 이 DB 의 저장이 쓰는 하위 폴더 이름. DB 안의 무작위 값과, 보관 폴더와 DB 파일이 서로를 보는 상대 경로로 정한다(spec 10.3).
 * 무작위 값은 경로가 같은 다른 DB(컨테이너 둘)를, 상대 경로는 무작위 값이 같은 DB(파일째 복사한 것)를 가른다. DB 폴더를 통째로 옮기면 그대로다.
 * 한 방향만 보면 설정을 옆 폴더(attachments 에서 copies)로 바꿔도 이름이 같아, 두 자리의 파일을 같은 것으로 안다
 */
export function storeFolderFor(db: Database.Database, root: string): string {
  const dbPath = dbPathFrom(root, db.name);
  const storePath = path.relative(path.dirname(realPathOf(path.resolve(db.name))), realPathOf(root));
  return createHash('sha256').update([storeIdOf(db), dbPath, storePath].join('\n')).digest('hex').slice(0, 32);
}

/** 하위 폴더의 경로. 이 모듈이 지은 이름이 아니면(손으로 고친 행) null */
export function storeDirFor(root: string, folder: string): string | null {
  return STORE_FOLDER.test(folder) ? path.join(root, folder) : null;
}

/** 행의 값으로 만드는 유일한 파일 경로. sha256 모양이 아니거나 모르는 종류면 null */
export function storedPathFor(dir: string, sha256: string, mediaType: string): string | null {
  const ext = STORED_COPY_EXTENSIONS.get(mediaType);
  return ext && SHA256.test(sha256) ? path.join(dir, sha256.slice(0, 2), `${sha256}.${ext}`) : null;
}

/** 표지에 적는 값: 표지가 든 하위 폴더에서 본 DB 파일의 상대 경로. DB 폴더를 통째로 옮겨도 같다 */
export function markValueFor(dir: string, dbName: string): string {
  return path.join('..', dbPathFrom(path.dirname(dir), dbName));
}

export type StoreMarkState = 'match' | 'missing' | 'mismatch';

export function readStoreMark(dir: string, dbName: string): StoreMarkState {
  let fd: number;
  try {
    fd = openSync(path.join(dir, MARK_NAME), READ_PLAIN);
  } catch (error) {
    return errnoOf(error) === 'ENOENT' ? 'missing' : 'mismatch';
  }
  try {
    if (!fstatSync(fd).isFile()) return 'mismatch';
    const buffer = Buffer.alloc(MARK_MAX_BYTES);
    const text = buffer.toString('utf8', 0, readSync(fd, buffer, 0, MARK_MAX_BYTES, 0));
    return text.replace(/\r?\n$/, '') === markValueFor(dir, dbName) ? 'match' : 'mismatch';
  } catch {
    return 'mismatch';
  } finally {
    closeSync(fd);
  }
}

/** 폴더 fsync 를 받지 않는 파일 시스템의 답. EIO 같은 디스크 오류는 저장을 되돌려야 해서 넣지 않는다 */
const NO_DIR_FSYNC = new Set(['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']);

/** 이름 바꾸기와 지우기를 디스크에 내린다 */
function syncDir(dir: string): void {
  const fd = openSync(dir, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } catch (error) {
    if (!NO_DIR_FSYNC.has(errnoOf(error) ?? '')) throw error;
  } finally {
    closeSync(fd);
  }
}

/**
 * 하위 폴더의 첫 저장만 표지를 만든다. 다른 값은 덮지 않는다(spec 10.3).
 * 이 하위 폴더의 행이 있는데 표지가 없으면 보관 디스크가 빠진 자리일 수 있어 만들지 않는다.
 * 첫 복사본보다 먼저 만들고 디스크에 내린다. 복사본만 남고 표지가 없으면 제 폴더에서도 지우기가 멈춘다
 */
function claimStoreMark(db: Database.Database, root: string, dir: string): void {
  if (readStoreMark(dir, db.name) !== 'missing' || storedFolders(db).includes(path.basename(dir))) return;
  const staged = path.join(root, STAGE_DIR, `${randomUUID()}.part`);
  try {
    const fd = openSync(staged, CREATE_NEW, FILE_MODE);
    try {
      writeSync(fd, `${markValueFor(dir, db.name)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(staged, path.join(dir, MARK_NAME));
  } finally {
    removeStagePath(staged);
  }
  syncDir(dir);
}

/** 아직 없는 보관 폴더는 만들지 않고, 있는 가장 가까운 윗폴더의 디스크를 본다 */
async function freeBytesAt(target: string, signal?: AbortSignal): Promise<number> {
  for (let dir = target; ; dir = path.dirname(dir)) {
    try {
      const { bavail, bsize } = await copyStep(() => statfs(dir), signal);
      return bavail * bsize;
    } catch (error) {
      if (errnoOf(error) !== 'ENOENT' || dir === path.dirname(dir)) throw toStoreError(error);
    }
  }
}

/** 복사본 bytes 를 쓰고도 DB 가 쓸 자리가 남는지 본다(spec 10.5). 모자라면 아무것도 쓰지 않고 attachment_storage_full */
export async function assertStoreRoom(root: string, dbName: string, bytes: number, signal?: AbortSignal): Promise<void> {
  const free = await freeBytesAt(root, signal);
  const dbBytes = (await copyStep(() => stat(dbName).catch(() => null), signal))?.size ?? 0;
  if (free - bytes < Math.max(MIN_ROOM_BYTES, dbBytes)) throw new AttachmentError('attachment_storage_full');
}

/** 다 쓴 임시 파일. 커밋까지 쥐고 있다가 placeStagedCopy 로 제자리에 놓고, 어디서 끝나든 undoStagedCopy 로 놓는다 */
export interface StagedCopy {
  readonly root: string;
  readonly stagePath: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  /** 이 호출이 새로 만든 제자리 파일. 전부터 있던 파일을 덮었으면 비어 있다. BUSY 로 다시 돌아도 첫 판정이 남는다 */
  createdPath: string | null;
  /** 임시 파일이 제자리로 갔다. 치울 임시 파일이 없다 */
  moved: boolean;
}

/** 이미 보관한 파일과 같은 첨부. 디스크 여유가 모자라 임시 파일을 쓰지 않는다(spec 10.5) */
export type HeldCopy = Pick<StagedCopy, 'root' | 'sha256' | 'sizeBytes'>;

export interface StoreStage {
  write(chunk: Uint8Array): Promise<void>;
  finish(): Promise<StagedCopy>;
  discard(): Promise<void>;
}

/**
 * 임시 파일을 열고 조각을 받는다. 이름이 될 sha256 은 쓴 바이트로 여기서 센다. 실패하면 임시 파일을 지우고 던진다.
 * dbName 을 주면 쓰는 동안에도 여유를 본다: 시작할 때의 셈은 함께 쓰는 다른 호출과 받아쓰기 사본의 크기를 모른다
 */
export async function openStoreStage(root: string, signal?: AbortSignal, dbName?: string): Promise<StoreStage> {
  // 폴더 확인은 동기라 상한으로 끊지 못한다. 멈춘 디스크는 이 여유 조회에서 먼저 걸린다
  await copyStep(() => statfs(root).catch(() => null), signal);
  ensureOwnedDir(root, toStoreError);
  ensureOwnedDir(path.join(root, STAGE_DIR), toStoreError);
  const stagePath = path.join(root, STAGE_DIR, `${randomUUID()}.part`);
  const drop = (handle: FileHandle): Promise<void> =>
    copyCleanup(async () => {
      await handle.close().catch(() => undefined);
      await unlink(stagePath);
    });
  const out = await copyStep(() => open(stagePath, CREATE_NEW, FILE_MODE), signal, (late) => void drop(late)).catch((error: unknown) => {
    throw toStoreError(error);
  });
  const hash = createHash('sha256');
  let sizeBytes = 0;
  let unsynced = 0;
  let dropped: Promise<void> | undefined;
  const discard = (): Promise<void> => (dropped ??= drop(out));
  const guarded = async <T>(step: () => Promise<T>): Promise<T> => {
    try {
      return await step();
    } catch (error) {
      await discard();
      throw toStoreError(error);
    }
  };
  return {
    discard,
    write: (chunk) =>
      guarded(async () => {
        for (let written = 0; written < chunk.length;) {
          const from = written;
          written += (await copyStep(() => out.write(chunk, from, chunk.length - from), signal)).bytesWritten;
        }
        hash.update(chunk);
        sizeBytes += chunk.length;
        unsynced += chunk.length;
        if (unsynced < SYNC_EVERY_BYTES) return;
        // 느린 디스크에서 마지막 한 번에 오래 묶이지 않고 시간 상한을 본다
        await copyStep(() => out.datasync(), signal);
        unsynced = 0;
        if (dbName !== undefined) await assertStoreRoom(root, dbName, 0, signal);
      }),
    finish: () =>
      guarded(async () => {
        await copyStep(() => out.chmod(FILE_MODE), signal);
        await copyStep(() => out.datasync(), signal);
        await copyStep(() => out.close(), signal);
        return { root, stagePath, sha256: hash.digest('hex'), sizeBytes, createdPath: null, moved: false };
      }),
  };
}

function removeStagePath(stagePath: string): void {
  try {
    unlinkSync(stagePath);
  } catch {
    // 이미 제자리로 옮겼거나, 1시간 뒤 정리가 지운다
  }
}

/** 제자리에 놓지 않은 복사본의 임시 파일을 지운다. 트랜잭션 밖이라 비동기로 지운다: 멈춘 디스크에서 동기로 지우면 서버 전체가 선다 */
export async function discardStagedCopy({ stagePath, moved }: StagedCopy): Promise<void> {
  if (!moved) await copyCleanup(() => unlink(stagePath));
}

/** 없는 경로만 false. 보지 못하는 경로는 있는 것으로 본다 */
export function pathExists(target: string): boolean {
  try {
    lstatSync(target);
    return true;
  } catch (error) {
    return errnoOf(error) !== 'ENOENT';
  }
}

function isPlainFile(target: string, sizeBytes?: number): boolean {
  try {
    const st = lstatSync(target);
    return st.isFile() && (sizeBytes === undefined || st.size === sizeBytes);
  } catch {
    return false;
  }
}

/**
 * 임시 파일을 제자리로 옮기고 행을 넣는다. 기억을 쓰는 IMMEDIATE 트랜잭션 안에서 부른다.
 * 같은 파일이 이미 있어도 덮는다: 이름이 sha256 이라 내용이 같고, 디스크에서 깨진 파일은 이때 고쳐진다
 */
export function placeStagedCopy(db: Database.Database, staged: StagedCopy, row: Omit<StoredCopyRow, 'id' | 'sha256' | 'store_folder' | 'size_bytes'>): void {
  if (!db.inTransaction) throw new Error('placeStagedCopy must run inside the write transaction');
  if (!narrowOwnedDir(staged.root)) throw new AttachmentError('attachment_conversion_failed');
  const folder = storeFolderFor(db, staged.root);
  const dir = path.join(staged.root, folder);
  const mediaType = storedMediaTypeOf(db, folder, staged.sha256) ?? row.media_type;
  const target = storedPathFor(dir, staged.sha256, mediaType);
  if (!target) throw new AttachmentError('attachment_conversion_failed');
  try {
    ensureOwnedDir(dir, toStoreError);
    claimStoreMark(db, staged.root, dir);
    const shard = path.dirname(target);
    ensureOwnedDir(shard, toStoreError);
    const existed = isPlainFile(target);
    if (!(existed && !isPlainFile(staged.stagePath))) renameSync(staged.stagePath, target);
    staged.moved = true;
    if (!existed) staged.createdPath = target;
    // 보관 폴더가 DB 와 다른 디스크면 행만 남고 파일이 사라지기도 한다. 행을 커밋하기 전에 이름을 내린다
    for (const parent of [shard, dir, staged.root]) syncDir(parent);
  } catch (error) {
    throw toStoreError(error);
  }
  insertStoredRow(db, { ...row, id: randomUUID(), sha256: staged.sha256, store_folder: folder, media_type: mediaType, size_bytes: staged.sizeBytes });
}

/**
 * 이미 보관한 파일에 행만 더한다. 기억을 쓰는 IMMEDIATE 트랜잭션 안에서 부른다.
 * 여유를 볼 때 있던 행이나 파일을 그 사이 정리가 지웠으면 새 파일이 필요한데 쓸 여유가 없다: attachment_storage_full
 */
export function placeHeldCopy(db: Database.Database, held: HeldCopy, row: Omit<StoredCopyRow, 'id' | 'sha256' | 'store_folder' | 'media_type' | 'size_bytes'>): void {
  if (!db.inTransaction) throw new Error('placeHeldCopy must run inside the write transaction');
  const folder = storeFolderFor(db, held.root);
  const dir = path.join(held.root, folder);
  const mediaType = storedMediaTypeOf(db, folder, held.sha256);
  const target = mediaType && storedPathFor(dir, held.sha256, mediaType);
  if (!target || ![held.root, dir, path.dirname(target)].every(narrowOwnedDir) || !isPlainFile(target, held.sizeBytes)) {
    throw new AttachmentError('attachment_storage_full');
  }
  insertStoredRow(db, { ...row, id: randomUUID(), sha256: held.sha256, store_folder: folder, media_type: mediaType, size_bytes: held.sizeBytes });
}

/** 이 호출이 제자리에 새로 놓은 파일인데 행이 없는가. 트랜잭션이 되돌려졌거나 다시 돌며 다른 길로 끝났다 */
export function lacksRow(db: Database.Database, { createdPath, sha256 }: StagedCopy): boolean {
  return createdPath !== null && storedMediaTypeOf(db, path.basename(path.dirname(path.dirname(createdPath))), sha256) === null;
}

/**
 * 어디서 끝나든 부른다. 임시 파일을 지우고, 이 호출이 새로 만든 제자리 파일은 그 하위 폴더에 그 sha256 의 행이 없을 때만 지운다.
 * 표지가 없거나 다르면 남긴다. 새 쓰기 트랜잭션 안에서 부른다. 커밋된 뒤에 불러도 행이 있어 파일이 남는다
 */
export function undoStagedCopy(db: Database.Database, staged: StagedCopy): void {
  if (!db.inTransaction) throw new Error('undoStagedCopy must run inside a write transaction');
  removeStagePath(staged.stagePath);
  if (!staged.createdPath || !lacksRow(db, staged)) return;
  const dir = path.dirname(path.dirname(staged.createdPath));
  if (!narrowOwnedDir(staged.root) || !narrowOwnedDir(dir) || readStoreMark(dir, db.name) !== 'match') return;
  unlinkOwned(staged.createdPath);
}

/**
 * 없으면 지운 것으로 본다. 폴더가 링크이거나 남의 것이거나, 지우지 못했거나 디스크에 내리지 못했으면 false.
 * 내리기 전에 행을 지우면 정전 뒤 파일만 되살아나 행 없는 파일로 남는다. 이미 없는 파일도 앞 차례가 내리지 못한 것일 수 있어 내린다
 */
function unlinkOwned(target: string): boolean {
  const dir = path.dirname(target);
  if (!pathExists(dir)) return true;
  if (!narrowOwnedDir(dir)) return false;
  try {
    unlinkSync(target);
  } catch (error) {
    if (errnoOf(error) !== 'ENOENT') return false;
  }
  try {
    syncDir(dir);
    return true;
  } catch {
    return false;
  }
}

/** 정리가 쓰는 지우기. 보관 폴더, 하위 폴더, 표지는 부르는 쪽이 같은 트랜잭션에서 확인한다. 모르는 종류면 파일 이름을 몰라 false */
export function removeStoredFile(dir: string, sha256: string, mediaType: string): boolean {
  // 이 모양이 아닌 이름으로는 만든 파일이 없다(손으로 고친 행)
  if (!SHA256.test(sha256)) return true;
  const target = storedPathFor(dir, sha256, mediaType);
  return target !== null && unlinkOwned(target);
}

/** 행에서 파일을 찾는 데 쓰는 칸 */
type StoredFileRow = Pick<StoredCopyRow, 'sha256' | 'store_folder' | 'media_type' | 'size_bytes'>;

/** 행이 가리키는 파일의 자리. 이 모듈이 지은 이름이 아니면 null */
export function storedFileOf(root: string, row: StoredFileRow): string | null {
  const dir = storeDirFor(root, row.store_folder);
  return dir && storedPathFor(dir, row.sha256, row.media_type);
}

/** 행에 적힌 하위 폴더에 복사본이 있는가(일반 파일, 크기 일치). 파일을 열지 않고 권한도 바꾸지 않는다 */
export function hasStoredFile(root: string, row: StoredFileRow): boolean {
  const target = storedFileOf(root, row);
  return target !== null && isPlainFile(target, row.size_bytes);
}

/**
 * 파일이 있는 첫 행. 하위 폴더 이름이 바뀐 DB 에는 폴더만 다른 행이 둘이기도 하다.
 * openStoredCopy 가 열 수 있는 파일만 있는 것으로 보아 읽기 권한까지 확인한다. 파일을 열지 않고 권한도 바꾸지 않는다. 비동기라 멈춘 디스크에서도 부르는 쪽이 끊는다.
 * 찾은 행이 없고 읽지 못한 행이 있으면 그 오류를 던진다: 끊긴 디스크의 EIO 나 EACCES 는 「없음」 이 아니다
 */
export async function findStoredCopy<T extends StoredFileRow>(root: string, rows: readonly T[]): Promise<T | null> {
  let unread: unknown;
  for (const row of rows) {
    try {
      if (await isReadableCopy(root, row)) return row;
    } catch (error) {
      unread ??= error;
    }
  }
  if (unread) throw unread;
  return null;
}

async function isReadableCopy(root: string, row: StoredFileRow): Promise<boolean> {
  const target = storedFileOf(root, row);
  if (!target) return false;
  try {
    const shard = path.dirname(target);
    for (const dir of [root, path.dirname(shard), shard]) {
      if (!isOwnedDir(await lstat(dir))) return false;
    }
    const st = await lstat(target);
    if (!st.isFile() || st.size !== row.size_bytes) return false;
    await access(target, fsConstants.R_OK);
    return true;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
}

/** 복사본을 읽기로 연다. 링크, 크기가 행과 다른 파일, 없는 파일은 null */
export async function openStoredCopy(root: string, row: StoredFileRow): Promise<FileHandle | null> {
  const target = storedFileOf(root, row);
  if (!target) return null;
  const shard = path.dirname(target);
  if (![root, path.dirname(shard), shard].every(narrowOwnedDir)) return null;
  let handle: FileHandle;
  try {
    handle = await open(target, READ_PLAIN);
  } catch {
    return null;
  }
  const st = await handle.stat().catch(() => null);
  if (st?.isFile() && st.size === row.size_bytes) return handle;
  await handle.close().catch(() => undefined);
  return null;
}

/** 오래된 임시 파일을 지운다. 이 모듈이 지은 이름의 일반 파일만 본다 */
export function sweepStaleStages(root: string, olderThanMs: number): void {
  const dir = path.join(root, STAGE_DIR);
  if (!narrowOwnedDir(dir)) return;
  for (const name of readdirSync(dir)) {
    if (!STAGE_NAME.test(name)) continue;
    const target = path.join(dir, name);
    try {
      const st = lstatSync(target);
      if (st.isFile() && st.mtimeMs < olderThanMs) unlinkSync(target);
    } catch {
      // 다른 정리와 겹쳐 사라졌거나, 다음 정리가 다시 본다
    }
  }
}

/** 하위 폴더에 있는 복사본 파일의 sha256. 파일을 열지 않는다 */
export function listStoredFileShas(dir: string): string[] {
  const shas: string[] = [];
  for (const shard of readdirSync(dir)) {
    if (!SHARD_NAME.test(shard) || !narrowOwnedDir(path.join(dir, shard))) continue;
    for (const name of readdirSync(path.join(dir, shard))) {
      const sha256 = name.split('.')[0]!;
      if (SHA256.test(sha256) && sha256.startsWith(shard)) shas.push(sha256);
    }
  }
  return shas;
}
