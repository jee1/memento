/* eslint-disable security/detect-non-literal-fs-filename -- 서버 전용 첨부 폴더(사본, 복사본)만 다루는 자리다. fs 사용은 attachment-fs-boundary.spec.ts 가 허용 파일로 한정한다. */
/** 서버 사용자만 쓰는 폴더의 만들기와 확인. 사본 폴더(spec 19.5, 21.3)와 복사본 보관 폴더(spec 10.3)가 함께 쓴다 */
import { closeSync, constants as fsConstants, fchmodSync, fstatSync, mkdirSync, openSync, rmdirSync, type Stats } from 'node:fs';
import path from 'node:path';
import { AttachmentError } from './attachment-errors.js';

const OWNED_DIR_MODE = 0o700;

function failed(): AttachmentError {
  return new AttachmentError('attachment_conversion_failed');
}

/** 서버 사용자의 폴더이고 그룹이나 남이 쓸 수 없는가. 링크를 따라가지 않은 상태 값으로 본다 */
export function isOwnedDir(st: Stats): boolean {
  const uidOk = typeof process.getuid !== 'function' || st.uid === process.getuid();
  return st.isDirectory() && uidOk && (st.mode & 0o022) === 0;
}

/**
 * 서버 사용자의 실제 폴더인지 보고, 남이 쓸 수 없는 넓은 권한(예: 0755)이면 0700 으로 좁힌다 (#2109).
 * 0700 이 된 것을 다시 확인했을 때만 true. 링크(O_NOFOLLOW), 남의 폴더, 그룹이나 남이 쓸 수 있는 폴더,
 * chmod 가 먹지 않는 마운트, 없는 경로는 false. 좁히기는 연 폴더 자체에 해서, 확인과 좁히기 사이에 경로가 바뀌어도 다른 곳을 고치지 않는다.
 */
export function narrowOwnedDir(p: string): boolean {
  let fd: number;
  try {
    fd = openSync(p, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
  } catch {
    return false;
  }
  try {
    const st = fstatSync(fd);
    if (!isOwnedDir(st)) return false;
    if ((st.mode & 0o777) === OWNED_DIR_MODE) return true;
    fchmodSync(fd, OWNED_DIR_MODE);
    return (fstatSync(fd).mode & 0o777) === OWNED_DIR_MODE;
  } catch {
    return false;
  } finally {
    closeSync(fd);
  }
}

/** 폴더 하나를 만들고(umask 와 상관없이 0700), 서버 사용자의 0700 폴더가 되었는지 확인한다. 아니면 attachment_conversion_failed. toError 는 만들다 난 fs 오류를 다른 코드로 가를 때 넘긴다 */
export function ensureOwnedDir(dir: string, toError: (error: unknown) => AttachmentError = failed): void {
  try {
    makeOwnedDir(dir);
  } catch (error) {
    throw toError(error);
  }
  // 새로 만든 폴더도 같은 확인을 지난다: 권한이 먹지 않는 마운트면 넓은 폴더에 쓰지 않는다.
  if (!narrowOwnedDir(dir)) throw failed();
}

/** 없으면 0700 으로 만든다. 이미 있으면 그대로 둔다. 쓰기 전에 부르는 쪽이 narrowOwnedDir 로 확인한다. fs 오류는 그대로 던진다 */
export function makeOwnedDir(dir: string): void {
  try {
    mkdirSync(path.dirname(dir), { recursive: true, mode: OWNED_DIR_MODE });
    mkdirSync(dir, { mode: OWNED_DIR_MODE });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return;
    throw error;
  }
  if (narrowOwnedDir(dir)) return;
  // umask 가 소유자 읽기를 빼면 새 폴더(비었다)가 열리지 않아 다시 만든다.
  // umask 는 프로세스 전체의 값이라 이때만, 남에게 더 좁은 쪽으로 바꾸고 바로 되돌린다
  rmdirSync(dir);
  const previous = process.umask(0o077);
  try {
    mkdirSync(dir, { mode: OWNED_DIR_MODE });
  } finally {
    process.umask(previous);
  }
}
