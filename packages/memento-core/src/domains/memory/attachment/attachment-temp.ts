/* eslint-disable security/detect-non-literal-fs-filename -- 서버 전용 임시 폴더만 다루는 자리다. fs 사용은 attachment-fs-boundary.spec.ts 가 허용 파일로 한정한다. */
import { constants as fsConstants } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { currentDbPath, isSpecialDbPath } from './attachment-db-path.js';
import { AttachmentError } from './attachment-errors.js';

const TEMP_ROOT_MODE = 0o700;
const TEMP_FILE_MODE = 0o600;
const STALE_TEMP_MS = 60 * 60 * 1000;

export interface AttachmentTempOptions {
  /** 임시 뿌리. 기본은 `<DB 폴더>/tmp/attachments`. */
  tempRoot?: string;
}

/** DB 폴더가 없는 지정(:memory:, file:)이면 임시 폴더를 둘 곳이 없어 attachment_conversion_failed. */
export function resolveAttachmentTempRoot(dbPath: string = currentDbPath()): string {
  if (isSpecialDbPath(dbPath)) throw conversionFailed();
  return path.join(path.dirname(path.resolve(dbPath)), 'tmp', 'attachments');
}

function conversionFailed(): AttachmentError {
  return new AttachmentError('attachment_conversion_failed');
}

/**
 * 뿌리가 서버 사용자의 실제 폴더인지 보고, 남이 쓸 수 없는 넓은 권한(예: 0755)이면 0700 으로 좁힌다 (#2109).
 * 0700 이 된 것을 다시 확인했을 때만 true. 남의 폴더, 그룹이나 남이 쓸 수 있는 폴더, chmod 가 먹지 않는 마운트는 false.
 * 링크는 O_NOFOLLOW 로 열리지 않고, 없는 경로는 ENOENT 로, open 오류를 그대로 던진다.
 * 좁히기는 연 폴더 자체에 해서, 확인과 좁히기 사이에 경로가 바뀌어도 다른 곳을 고치지 않는다.
 */
async function narrowOwnedDir(dir: string): Promise<boolean> {
  const handle = await open(dir, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
  try {
    const st = await handle.stat();
    const uidOk = typeof process.getuid !== 'function' || st.uid === process.getuid();
    if (!st.isDirectory() || !uidOk) return false;
    const mode = st.mode & 0o777;
    if (mode === TEMP_ROOT_MODE) return true;
    if ((mode & 0o022) !== 0) return false;
    await handle.chmod(TEMP_ROOT_MODE);
    return ((await handle.stat()).mode & 0o777) === TEMP_ROOT_MODE;
  } finally {
    await handle.close();
  }
}

/** 뿌리가 없으면 만들고(umask 와 상관없이 0700), 서버 사용자의 0700 폴더가 되었는지 확인한다. */
async function ensureTempRoot(tempRoot: string): Promise<void> {
  try {
    await mkdir(path.dirname(tempRoot), { recursive: true, mode: TEMP_ROOT_MODE });
    await mkdir(tempRoot, { mode: TEMP_ROOT_MODE });
    await chmod(tempRoot, TEMP_ROOT_MODE);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw conversionFailed();
  }
  // 새로 만든 뿌리도 같은 확인을 지난다: chmod 가 먹지 않는 마운트면 넓은 폴더에 쓰지 않는다.
  try {
    if (!(await narrowOwnedDir(tempRoot))) throw conversionFailed();
  } catch {
    throw conversionFailed();
  }
}

/** 변환 전용 무작위 이름 폴더(0700)를 만든다. 임시 뿌리가 없으면 만든다. */
export async function createJobDir(opts: AttachmentTempOptions = {}): Promise<string> {
  const tempRoot = opts.tempRoot ?? resolveAttachmentTempRoot();
  await ensureTempRoot(tempRoot);
  try {
    return await mkdtemp(path.join(tempRoot, 'job-'));
  } catch {
    throw conversionFailed();
  }
}

/** 변환 폴더 안에 파일 하나를 O_EXCL, O_NOFOLLOW, 0600 으로 쓰고 경로를 돌려준다. name 은 폴더 구분자가 없는 이름이다. */
export async function writeJobFile(dir: string, bytes: Uint8Array, name = 'input.bin'): Promise<string> {
  if (name === '' || name !== path.basename(name) || name === '.' || name === '..') throw conversionFailed();
  const filePath = path.join(dir, name);
  try {
    const handle = await open(
      filePath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW,
      TEMP_FILE_MODE,
    );
    try {
      await handle.chmod(TEMP_FILE_MODE);
      await handle.writeFile(bytes);
    } finally {
      await handle.close();
    }
  } catch {
    throw conversionFailed();
  }
  return filePath;
}

/** 변환 폴더째 지운다. 임시 뿌리 바로 아래 폴더만 지우고, 그 밖은 건드리지 않는다. */
export async function removeJobDir(dir: string, opts: AttachmentTempOptions = {}): Promise<void> {
  const tempRoot = path.resolve(opts.tempRoot ?? resolveAttachmentTempRoot());
  const target = path.resolve(dir);
  if (path.dirname(target) !== tempRoot) throw conversionFailed();
  await rm(target, { recursive: true, force: true });
}

/**
 * 기동 때와 첨부가 든 remember 마다 부른다. 뿌리 바로 아래에서 olderThanMs 보다 오래 안 바뀐 항목을 지우고 지운 수를 돌려준다.
 * 뿌리가 없으면 만들지 않고 0. 남이 쓸 수 없는 넓은 권한이면 0700 으로 좁힌 뒤 정리하고, 링크, 남의 것, 그룹이나 남이 쓸 수 있으면 건드리지 않고 attachment_conversion_failed.
 */
export async function sweepStaleTemp(
  olderThanMs: number = STALE_TEMP_MS,
  opts: AttachmentTempOptions & { now?: number } = {},
): Promise<number> {
  const dbPath = currentDbPath();
  if (!opts.tempRoot && isSpecialDbPath(dbPath)) return 0;
  const tempRoot = opts.tempRoot ?? resolveAttachmentTempRoot(dbPath);
  let names: string[];
  try {
    if (!(await narrowOwnedDir(tempRoot))) throw conversionFailed();
    names = await readdir(tempRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw conversionFailed();
  }
  const cutoff = (opts.now ?? Date.now()) - olderThanMs;
  let removed = 0;
  for (const name of names) {
    const entry = path.join(tempRoot, name);
    try {
      if ((await lstat(entry)).mtimeMs < cutoff) {
        await rm(entry, { recursive: true, force: true });
        removed += 1;
      }
    } catch {
      // 다른 정리와 겹쳐 이미 사라진 항목은 건너뛴다.
    }
  }
  return removed;
}
