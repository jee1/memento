import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  backupDirMode,
  backupFileMode,
  copyFileKeepingTargetMode,
  createBackupFile,
  ensureBackupDir,
  isSameFile,

  narrowBackupFileMode,
} from './backup-file-mode.js';

const modeOf = (path: string) => statSync(path).mode & 0o777;

describe.skipIf(process.platform === 'win32')('backup-file-mode', () => {
  let dir: string;
  let umask: number;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'memento-backup-mode-'));
    umask = process.umask(0o002);
  });

  afterEach(() => {
    process.umask(umask);
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    [0o600, 0o600],
    [0o640, 0o640],
    [0o644, 0o644],
    [0o755, 0o644],
    // 읽기 전용 원본도 사본은 쓸 수 있어야 해서 주인 쓰기만 더한다
    [0o400, 0o600],
  ])('creates the backup file no more open than a %o DB, whatever the umask', (dbMode, expected) => {
    const db = join(dir, 'memory.db');
    writeFileSync(db, 'x');
    chmodSync(db, dbMode);
    const backup = join(dir, 'backup.db');

    createBackupFile(backup, db);

    expect(modeOf(backup)).toBe(expected);
    expect(statSync(backup).size).toBe(0);
  });

  it('refuses to reuse an existing backup path', () => {
    const db = join(dir, 'memory.db');
    writeFileSync(db, 'x');
    const backup = join(dir, 'backup.db');
    writeFileSync(backup, 'kept');

    expect(() => createBackupFile(backup, db)).toThrow(/EEXIST/);
  });

  it('creates new folders no more open than the DB folder and leaves an existing one alone', () => {
    const dbDir = join(dir, 'data');
    mkdirSync(dbDir);
    chmodSync(dbDir, 0o750);
    const nested = join(dbDir, 'backups', 'inner');

    ensureBackupDir(nested, dbDir);

    expect(modeOf(join(dbDir, 'backups'))).toBe(0o750);
    expect(modeOf(nested)).toBe(0o750);

    const existing = join(dir, 'existing');
    mkdirSync(existing);
    chmodSync(existing, 0o777);
    ensureBackupDir(existing, dbDir);
    expect(modeOf(existing)).toBe(0o777);
  });

  it('narrows a copy that ended up more open than the DB and never widens one', () => {
    const db = join(dir, 'memory.db');
    writeFileSync(db, 'x');
    chmodSync(db, 0o640);
    const wide = join(dir, 'wide.db');
    writeFileSync(wide, '');
    chmodSync(wide, 0o666);
    const narrow = join(dir, 'narrow.db');
    writeFileSync(narrow, '');
    chmodSync(narrow, 0o600);

    expect(narrowBackupFileMode(wide, db)).toBe(true);
    expect(narrowBackupFileMode(narrow, db)).toBe(true);

    expect(modeOf(wide)).toBe(0o640);
    expect(modeOf(narrow)).toBe(0o600);
    expect(narrowBackupFileMode(join(dir, 'missing.db'), db)).toBe(false);
  });

  it('copies into an existing file without taking the source mode', () => {
    const src = join(dir, 'backup.db');
    writeFileSync(src, 'restored'.repeat(200_000));
    chmodSync(src, 0o644);
    const dest = join(dir, 'memory.db');
    writeFileSync(dest, 'current and longer than nothing');
    chmodSync(dest, 0o600);
    const inode = statSync(dest).ino;

    copyFileKeepingTargetMode(src, dest);

    expect(readFileSync(dest).equals(readFileSync(src))).toBe(true);
    expect(modeOf(dest)).toBe(0o600);
    expect(statSync(dest).ino).toBe(inode);

    const fresh = join(dir, 'fresh.db');
    copyFileKeepingTargetMode(src, fresh);
    expect(readFileSync(fresh).equals(readFileSync(src))).toBe(true);
  });

  it.each([
    ['the same path', (src: string) => src],
    ['a hard link', (src: string, dir: string) => { const link = join(dir, 'hard.db'); linkSync(src, link); return link; }],
    ['a symbolic link', (src: string, dir: string) => { const link = join(dir, 'sym.db'); symlinkSync(src, link); return link; }],
  ])('leaves the file as it is when the target is %s to the source', (_name, target) => {
    const src = join(dir, 'backup.db');
    writeFileSync(src, 'keep me');
    chmodSync(src, 0o600);

    copyFileKeepingTargetMode(src, target(src, dir));

    expect(readFileSync(src, 'utf8')).toBe('keep me');
    expect(modeOf(src)).toBe(0o600);
  });

  it('compares real paths when the file system gives no inode numbers', () => {
    const src = join(dir, 'a.db');
    const other = join(dir, 'b.db');
    writeFileSync(src, 'a');
    writeFileSync(other, 'b');
    const link = join(dir, 'link.db');
    symlinkSync(src, link);
    const noInode = { dev: 0n, ino: 0n } as Parameters<typeof isSameFile>[0];

    expect(isSameFile(noInode, noInode, src, link)).toBe(true);
    expect(isSameFile(noInode, noInode, src, other)).toBe(false);
    expect(isSameFile(noInode, noInode, src, join(dir, 'missing.db'))).toBe(false);
  });

  it('falls back to owner-only modes when the reference cannot be read', () => {
    expect(backupFileMode(join(dir, 'missing.db'))).toBe(0o600);
    expect(backupDirMode(join(dir, 'missing'))).toBe(0o700);
  });
});
