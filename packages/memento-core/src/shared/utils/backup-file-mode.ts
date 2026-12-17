/**
 * DB 사본(백업, 격리 사본)과 그 폴더를 원본 DB 와 그 폴더의 권한보다 넓지 않게 만든다.
 *
 * 권한은 만들 때의 mode 로 정한다(SQLite 는 미리 만든 빈 파일에 쓴다). chmod 는 미리 만든 파일이 없을 때 좁히는 데만 쓰고,
 * 바꾸지 못해도 던지지 않는다. 그래서 주인이 다른 볼륨(Docker)이나 권한 비트가 없는 파일 시스템(Windows)에서도 권한 때문에
 * 백업이 실패하지 않는다. umask 는 그대로 적용된다. 이미 있는 폴더의 권한은 건드리지 않는다.
 */
import {
  type BigIntStats,
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';

/** 원본 DB 의 읽기, 쓰기 비트에 주인 읽기, 쓰기만 더한다(실행 비트는 붙이지 않는다). 원본이 읽기 전용이어도 사본을 쓸 수 있어야 한다. 읽지 못하면 600. */
export function backupFileMode(dbPath: string): number {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- 호출자가 연 DB 파일 경로다.
    return (statSync(dbPath).mode & 0o666) | 0o600;
  } catch {
    return 0o600;
  }
}

/** 기준 폴더(DB 가 든 폴더)의 권한 비트에 주인 rwx 만 더한다. 읽지 못하면 700. */
export function backupDirMode(referenceDir: string): number {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- DB 가 든 폴더 경로다.
    return (statSync(referenceDir).mode & 0o777) | 0o700;
  } catch {
    return 0o700;
  }
}

/** 사본 폴더를 만든다. 새로 만드는 폴더(중간 폴더 포함)만 기준 폴더보다 넓지 않은 권한을 받는다. 이미 있으면 그대로 둔다. */
export function ensureBackupDir(dir: string, referenceDir: string): void {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- DB 옆 사본 폴더다.
  mkdirSync(dir, { recursive: true, mode: backupDirMode(referenceDir) });
}

/**
 * 사본을 쓸 빈 파일을 원본 DB 보다 넓지 않은 권한으로 먼저 만든다. backup API 와 VACUUM INTO 는 이 빈 파일에 그대로 쓰고
 * (같은 inode), 그 사본이 만드는 -wal, -shm 도 SQLite 가 이 파일의 권한을 따라 만든다. 이미 있으면 EEXIST 로 던진다.
 */
export function createBackupFile(path: string, dbPath: string): void {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- 호출자가 정한 사본 경로다.
  writeFileSync(path, '', { flag: 'wx', mode: backupFileMode(dbPath) });
}

/**
 * 사본의 권한이 원본 DB 보다 넓으면 좁힌다(좁히기만 한다). 미리 만든 빈 파일이 없어 SQLite 가 새로 만든 경우에 쓴다.
 * 바꾸지 못하면(주인이 다른 볼륨 등) false 를 돌려준다. 호출자가 알리고 진행한다.
 */
export function narrowBackupFileMode(path: string, dbPath: string): boolean {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- 호출자가 만든 사본 경로다.
    const mode = statSync(path).mode & 0o777;
    const allowed = backupFileMode(dbPath);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- 호출자가 만든 사본 경로다.
    if ((mode & ~allowed) !== 0) chmodSync(path, mode & allowed);
    return true;
  } catch {
    return false;
  }
}

/**
 * 두 fd 가 같은 파일인지 본다. dev, ino 가 믿을 만하면(ino 가 0 이 아니면) 그것으로, 아니면(일부 Windows 파일 시스템)
 * 실제 경로로 견준다.
 */
export function isSameFile(src: BigIntStats, dest: BigIntStats, srcPath: string, destPath: string): boolean {
  if (src.ino !== 0n && dest.ino !== 0n) return src.dev === dest.dev && src.ino === dest.ino;
  try {
    return realpathSync.native(srcPath) === realpathSync.native(destPath);
  } catch {
    return false;
  }
}

/**
 * src 의 내용을 dest 에 그대로 쓴다. dest 가 있으면 그 파일(같은 inode)에 덮어써 있던 파일의 권한을 지킨다(copyFileSync 는
 * 대상 권한을 원본의 것으로 바꾼다). dest 가 없으면 src 의 권한(실행 비트 제외, umask 적용)으로 만든다.
 * 둘이 같은 파일(같은 경로, 하드 링크, 심볼릭 링크)이면 아무것도 하지 않는다. 그래서 dest 를 자르지 않고 열어 견준 뒤에 자른다.
 */
export function copyFileKeepingTargetMode(src: string, dest: string): void {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- 호출자가 정한 백업 경로다.
  const srcFd = openSync(src, 'r');
  try {
    const srcStat = fstatSync(srcFd, { bigint: true });
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- 호출자가 정한 DB 경로다.
    const destFd = openSync(dest, constants.O_WRONLY | constants.O_CREAT, Number(srcStat.mode) & 0o666);
    try {
      if (isSameFile(srcStat, fstatSync(destFd, { bigint: true }), src, dest)) return;
      ftruncateSync(destFd, 0);
      const buffer = Buffer.alloc(1024 * 1024);
      let position = 0;
      for (;;) {
        const read = readSync(srcFd, buffer, 0, buffer.length, position);
        if (read === 0) break;
        let written = 0;
        while (written < read) written += writeSync(destFd, buffer, written, read - written);
        position += read;
      }
      fsyncSync(destFd);
    } finally {
      closeSync(destFd);
    }
  } finally {
    closeSync(srcFd);
  }
}
