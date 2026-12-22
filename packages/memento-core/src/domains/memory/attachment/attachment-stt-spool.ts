/* eslint-disable security/detect-non-literal-fs-filename -- 서버 전용 받아쓰기 사본 폴더만 다루는 자리다. fs 사용은 attachment-fs-boundary.spec.ts 가 허용 파일로 한정한다. */
/**
 * 작업 사본 폴더: 받아쓰기는 `<DB 폴더>/tmp/stt-spool` (#1937 단계 4, spec 19.5), 그림 설명은 describeSpoolRoot (단계 9, spec 21.3).
 * 사본 이름은 `<작업 id>.<ext>`, 자식 작업 폴더는 `work-<작업 id>` 라 정리와 삭제가 작업 행만 보고 지울 파일을 안다.
 * 일꾼의 쓰기 트랜잭션 사이에서 부르므로 모두 동기다.
 */
import { chmodSync, closeSync, constants as fsConstants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { isSpecialDbPath } from './attachment-db-path.js';
import { AttachmentError } from './attachment-errors.js';
import { SPOOL_EXTENSIONS } from './attachment-transcription-job.js';

const SPOOL_ROOT_MODE = 0o700;
const WORK_PREFIX = 'work-';
const DESCRIBE_SPOOL_DIR = 'describe-spool';
/** 이 폴더 모양을 쓰는 사본의 확장자: 소리와 그림 설명 사본(jpg, spec 21.3) */
const SPOOL_FILE_EXTENSIONS = [...SPOOL_EXTENSIONS, 'jpg'] as const;
export type SpoolFileExt = (typeof SPOOL_FILE_EXTENSIONS)[number];
/** 서버가 뽑는 작업 id 모양. 손으로 고친 행의 id 가 경로 밖을 가리키지 못하게 한다 */
const JOB_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** DB 폴더가 없는 지정(:memory:, 빈 값, file:)이면 null: 사본을 둘 곳이 없다 */
export function resolveSpoolRoot(dbName: string): string | null {
  if (dbName === '' || isSpecialDbPath(dbName)) return null;
  return path.join(path.dirname(path.resolve(dbName)), 'tmp', 'stt-spool');
}

/**
 * 그림 설명 사본 폴더 `<DB 폴더>/tmp/describe-spool/<DB 파일 이름>`. DB 파일마다 하위 폴더를 둔다:
 * 며칠을 기다리는 사본을 같은 폴더의 다른 DB 가 「행 없는 사본」 으로 보고 지우지 않게 하려는 것이다(spec 21.3).
 * 링크로 연 DB 도 같은 폴더를 보게 실제 파일 이름을 쓴다
 */
export function describeSpoolRoot(dbName: string): string | null {
  if (dbName === '' || isSpecialDbPath(dbName)) return null;
  const file = realPathOf(path.resolve(dbName));
  return path.join(path.dirname(file), 'tmp', DESCRIBE_SPOOL_DIR, path.basename(file));
}

/** 아직 없는 파일이면 받은 경로 그대로 */
function realPathOf(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    return file;
  }
}

function isJobId(id: string): boolean {
  return JOB_ID.test(id);
}

function failed(): AttachmentError {
  return new AttachmentError('attachment_conversion_failed');
}

/**
 * 서버 사용자의 실제 폴더인지 보고, 남이 쓸 수 없는 넓은 권한(예: 0755)이면 0700 으로 좁힌다 (#2109).
 * 0700 이 된 것을 다시 확인했을 때만 true. 링크(O_NOFOLLOW), 남의 폴더, 그룹이나 남이 쓸 수 있는 폴더,
 * chmod 가 먹지 않는 마운트, 없는 경로는 false. 좁히기는 연 폴더 자체에 해서, 확인과 좁히기 사이에 경로가 바뀌어도 다른 곳을 고치지 않는다.
 */
function narrowOwnedDir(p: string): boolean {
  let fd: number;
  try {
    fd = openSync(p, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
  } catch {
    return false;
  }
  try {
    const st = fstatSync(fd);
    const uidOk = typeof process.getuid !== 'function' || st.uid === process.getuid();
    if (!st.isDirectory() || !uidOk) return false;
    const mode = st.mode & 0o777;
    if (mode === SPOOL_ROOT_MODE) return true;
    if ((mode & 0o022) !== 0) return false;
    fchmodSync(fd, SPOOL_ROOT_MODE);
    return (fstatSync(fd).mode & 0o777) === SPOOL_ROOT_MODE;
  } catch {
    return false;
  } finally {
    closeSync(fd);
  }
}

/** 폴더 하나를 만들고(umask 와 상관없이 0700), 서버 사용자의 0700 폴더가 되었는지 확인한다. 아니면 attachment_conversion_failed */
function ensureOwnedDir(dir: string): void {
  try {
    mkdirSync(path.dirname(dir), { recursive: true, mode: SPOOL_ROOT_MODE });
    mkdirSync(dir, { mode: SPOOL_ROOT_MODE });
    chmodSync(dir, SPOOL_ROOT_MODE);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw failed();
  }
  // 새로 만든 폴더도 같은 확인을 지난다: chmod 가 먹지 않는 마운트면 넓은 폴더에 쓰지 않는다.
  if (!narrowOwnedDir(dir)) throw failed();
}

/** 서버가 만들고 확인할 폴더. 그림 설명은 DB 이름 폴더의 부모(describe-spool)도 서버 것이라, 링크나 남의 폴더를 지나 쓰거나 지우지 않게 함께 본다 */
function ownedDirsOf(root: string): string[] {
  const parent = path.dirname(root);
  return path.basename(parent) === DESCRIBE_SPOOL_DIR ? [parent, root] : [root];
}

export function ensureSpoolRoot(root: string): void {
  for (const dir of ownedDirsOf(root)) ensureOwnedDir(dir);
}

function isOwnedRoot(root: string): boolean {
  return ownedDirsOf(root).every(narrowOwnedDir);
}

function assertJobId(id: string): void {
  if (!isJobId(id)) throw failed();
}

export function spoolPathFor(root: string, id: string, ext: SpoolFileExt): string {
  assertJobId(id);
  return path.join(root, `${id}.${ext}`);
}

export function workDirFor(root: string, id: string): string {
  assertJobId(id);
  return path.join(root, `${WORK_PREFIX}${id}`);
}

export function hasSpoolFile(root: string, id: string, ext: SpoolFileExt): boolean {
  try {
    return lstatSync(spoolPathFor(root, id, ext)).isFile();
  } catch {
    return false;
  }
}

/** 자식의 작업 폴더(0700)를 새로 만든다. 앞 시도가 남긴 폴더는 지우고 다시 만든다 */
export function createWorkDir(root: string, id: string): string {
  ensureSpoolRoot(root);
  const dir = workDirFor(root, id);
  try {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { mode: SPOOL_ROOT_MODE });
    chmodSync(dir, SPOOL_ROOT_MODE);
  } catch {
    throw failed();
  }
  return dir;
}

/** 다시 돌릴 작업의 작업 폴더만 지운다. 사본은 남긴다. 못 지운 것은 다음 createWorkDir 가 지운다 */
export function removeWorkDir(root: string, id: string): void {
  if (!isJobId(id) || !isOwnedRoot(root)) return;
  try {
    rmSync(workDirFor(root, id), { recursive: true, force: true });
  } catch {
    // createWorkDir 가 다시 지운다
  }
}

function rootMissing(root: string): boolean {
  try {
    lstatSync(root);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/**
 * 작업 하나의 사본(어느 확장자든)과 작업 폴더를 지운다. 이미 없으면 넘어간다.
 * 다 지웠거나 뿌리가 아예 없으면 true. 뿌리가 링크이거나 남의 폴더이거나 지우지 못한 것이 있으면 false: 부르는 쪽이 행을 남겨 다음 정리가 다시 본다
 */
export function removeJobFiles(root: string, id: string): boolean {
  if (!isJobId(id)) return true;
  if (rootMissing(root)) return true;
  // 뿌리가 링크이거나 남의 폴더면 그 밖의 같은 이름을 지우게 되어 건드리지 않는다
  if (!isOwnedRoot(root)) return false;
  let removed = true;
  const targets = [...SPOOL_FILE_EXTENSIONS.map((ext) => spoolPathFor(root, id, ext)), workDirFor(root, id)];
  for (const target of targets) {
    try {
      rmSync(target, { recursive: true, force: true });
    } catch {
      removed = false;
    }
  }
  return removed;
}

/** 사본 폴더 항목을 그 이름이 가리키는 작업 id 로. 모르는 모양이면 null */
export function jobIdOfEntry(name: string): string | null {
  const id = (name.startsWith(WORK_PREFIX) ? name.slice(WORK_PREFIX.length) : name).split('.')[0] ?? '';
  return isJobId(id) ? id : null;
}

export interface SpoolEntry {
  name: string;
  mtimeMs: number;
}

/** 뿌리가 없거나 서버 사용자의 폴더가 아니면 빈 목록(남의 폴더와 링크는 건드리지 않는다) */
export function listSpoolEntries(root: string): SpoolEntry[] {
  if (!isOwnedRoot(root)) return [];
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  const entries: SpoolEntry[] = [];
  for (const name of names) {
    try {
      entries.push({ name, mtimeMs: lstatSync(path.join(root, name)).mtimeMs });
    } catch {
      // 다른 정리와 겹쳐 사라진 항목
    }
  }
  return entries;
}

/** 목록에서 고른 항목 하나를 지운다. name 은 폴더 구분자가 없는 이름이다 */
export function removeSpoolEntry(root: string, name: string): void {
  if (name === '' || name !== path.basename(name) || name === '.' || name === '..') return;
  try {
    rmSync(path.join(root, name), { recursive: true, force: true });
  } catch {
    // 다음 정리가 다시 본다
  }
}
