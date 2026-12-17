/**
 * BackupManager 테스트
 * 백업 관리자 테스트
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  BACKUP_MAX_RESTARTS,
  BackupManager,
  createBackupRestartGuard,
} from './backup-manager.js';
import Database from 'better-sqlite3';
import { setupTestDatabase, cleanupTestDatabase } from '../../../../test/helpers/test-database.js';
import fs, {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

describe('BackupManager', () => {
  let db: Database.Database;
  let backupManager: BackupManager;
  let testRoot: string;
  let dbPath: string;
  let backupsDir: string;

  beforeEach(async () => {
    db = await setupTestDatabase();
    testRoot = mkdtempSync(join(tmpdir(), 'memento-backup-manager-'));
    dbPath = join(testRoot, 'memory.db');
    backupsDir = join(testRoot, 'backups');
    backupManager = new BackupManager(backupsDir);
  });

  afterEach(() => {
    // 데이터베이스 정리
    try {
      cleanupTestDatabase(db);
    } catch (error) {
      // 정리 실패는 무시
    }

    rmSync(testRoot, { recursive: true, force: true });
  });

  describe('createBackup', () => {
    const partialNamePattern = /^\.memory-backup-partial-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.db$/;

    function openWalDatabase(): Database.Database {
      const fileDb = new Database(dbPath);
      fileDb.pragma('journal_mode = WAL');
      fileDb.pragma('wal_autocheckpoint = 0');
      fileDb.exec(`
        CREATE TABLE wal_notes (id INTEGER PRIMARY KEY, note TEXT NOT NULL);
        INSERT INTO wal_notes (note) VALUES ('committed in wal');
      `);
      return fileDb;
    }

    async function captureCreateFailure(
      fileDb: Database.Database,
      expectedReason: string
    ): Promise<Error> {
      try {
        await backupManager.createBackup(fileDb, '2.0');
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
        const caught = error as Error;
        expect(caught.message).toContain(expectedReason);
        expect(caught.message).not.toContain(testRoot);
        expect(JSON.stringify(caught)).not.toContain(testRoot);
        return caught;
      }

      throw new Error(`expected ${expectedReason}`);
    }

    function backupDirectoryNames(): string[] {
      return fs.readdirSync(backupsDir).sort();
    }

    function expectNoAttemptResidue(): void {
      expect(backupDirectoryNames()).toEqual([]);
    }

    it('메모리 데이터베이스는 백업 API를 사용할 수 없어야 함', async () => {
      // Given: 메모리 데이터베이스
      // When & Then: 백업 생성 시 에러 발생 (메모리 DB는 백업 API 미지원)
      await expect(
        backupManager.createBackup(db, '1.0')
      ).rejects.toThrow();
    });

    it('removes stale in-progress partial (+ wal/shm) before writing a new backup', async () => {
      const staleBase = '.memory-backup-partial-a1b2c3d4-e5f6-4789-a012-3456789abcde.db';
      const nearMiss = '.memory-backup-partial-a1b2c3d4-e5f6-5789-a012-3456789abcde.db';
      mkdirSync(backupsDir, { recursive: true });
      writeFileSync(join(backupsDir, staleBase), 'stale-partial');
      writeFileSync(join(backupsDir, `${staleBase}-wal`), 'wal');
      writeFileSync(join(backupsDir, `${staleBase}-shm`), 'shm');
      writeFileSync(join(backupsDir, nearMiss), 'near-miss');

      const fileDb = openWalDatabase();
      try {
        const result = await backupManager.createBackup(fileDb, '2.0');
        const names = backupDirectoryNames();

        expect(names).not.toContain(staleBase);
        expect(names).not.toContain(`${staleBase}-wal`);
        expect(names).not.toContain(`${staleBase}-shm`);
        expect(names).toContain(nearMiss);
        expect(names).toContain(basename(result.backupPath));
        expect(existsSync(result.backupPath)).toBe(true);
        expect(result.integrityCheck).toBe('ok');
      } finally {
        fileDb.close();
      }
    });

    it('publishes a standalone validated online backup containing committed WAL content', async () => {
      const fileDb = new Database(dbPath);
      const publicationEvents: string[] = [];
      const realLinkSync = fs.linkSync.bind(fs);
      const realUnlinkSync = fs.unlinkSync.bind(fs);
      const linkSpy = vi.spyOn(fs, 'linkSync').mockImplementation(((existingPath, newPath) => {
        expect(existsSync(String(newPath))).toBe(false);
        expect(existsSync(String(existingPath))).toBe(true);
        expect(basename(String(existingPath))).toMatch(partialNamePattern);
        publicationEvents.push('link');
        return realLinkSync(existingPath, newPath);
      }) as typeof fs.linkSync);
      const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation(((path) => {
        if (partialNamePattern.test(basename(String(path)))) {
          expect(publicationEvents).toEqual(['link']);
          publicationEvents.push('unlink-partial');
        }
        return realUnlinkSync(path);
      }) as typeof fs.unlinkSync);

      try {
        fileDb.pragma('journal_mode = WAL');
        fileDb.pragma('wal_autocheckpoint = 0');
        fileDb.exec(`
          CREATE TABLE wal_notes (id INTEGER PRIMARY KEY, note TEXT NOT NULL);
          INSERT INTO wal_notes (note) VALUES ('committed in wal');
        `);

        const result = await backupManager.createBackup(fileDb, '2.0');
        const backup = new Database(result.backupPath, { readonly: true });

        try {
          expect(backup.prepare('SELECT note FROM wal_notes').pluck().get()).toBe('committed in wal');
          expect(result.size).toBeGreaterThan(0);
          expect(result.size).toBe(result.expectedSize);
          expect(result.integrityCheck).toBe('ok');
          expect(backup.pragma('page_count', { simple: true })).toBe(result.totalPages);
          expect(backup.pragma('page_size', { simple: true })).toBe(result.expectedSize / result.totalPages);
          expect(backup.pragma('journal_mode', { simple: true })).toBe('delete');
        } finally {
          backup.close();
        }

        expect(existsSync(`${result.backupPath}-wal`)).toBe(false);
        expect(existsSync(`${result.backupPath}-shm`)).toBe(false);
        expect(fs.readdirSync(backupsDir)).toEqual([basename(result.backupPath)]);
        expect(publicationEvents).toEqual(['link', 'unlink-partial']);
      } finally {
        linkSpy.mockRestore();
        unlinkSpy.mockRestore();
        fileDb.close();
      }
    });

    it('removes partial db, wal, and shm when the online backup write fails', async () => {
      const fileDb = openWalDatabase();
      const backupSpy = vi.spyOn(fileDb, 'backup').mockImplementation((async destination => {
        const path = String(destination);
        writeFileSync(path, 'partial');
        writeFileSync(`${path}-wal`, 'wal');
        writeFileSync(`${path}-shm`, 'shm');
        throw new Error('raw write path leak');
      }) as Database.Database['backup']);

      try {
        await captureCreateFailure(fileDb, 'backup-write-failed');
        expectNoAttemptResidue();
      } finally {
        backupSpy.mockRestore();
        fileDb.close();
      }
    });

    it.each([
      ['zero-byte backup', 0],
      ['snapshot size mismatch', 1],
    ])('removes the current attempt after %s validation fails', async (_name, reportedSize) => {
      const fileDb = openWalDatabase();
      const realStatSync = fs.statSync.bind(fs);
      const statSpy = vi.spyOn(fs, 'statSync').mockImplementation(((path, options?: fs.StatOptions) => {
        const stats = realStatSync(path, options as never);
        if (partialNamePattern.test(basename(String(path)))) {
          return { ...stats, size: reportedSize };
        }
        return stats;
      }) as typeof fs.statSync);

      try {
        await captureCreateFailure(fileDb, 'backup-size-mismatch');
        expectNoAttemptResidue();
      } finally {
        statSpy.mockRestore();
        fileDb.close();
      }
    });

    it('removes the current attempt after snapshot page metadata mismatch', async () => {
      const fileDb = openWalDatabase();
      const realBackup = fileDb.backup.bind(fileDb);
      const backupSpy = vi.spyOn(fileDb, 'backup').mockImplementation((async destination => {
        const metadata = await realBackup(destination);
        return { ...metadata, totalPages: metadata.totalPages + 1 };
      }) as Database.Database['backup']);

      try {
        await captureCreateFailure(fileDb, 'backup-validation-failed');
        expectNoAttemptResidue();
      } finally {
        backupSpy.mockRestore();
        fileDb.close();
      }
    });

    it('removes the current attempt after incomplete backup metadata', async () => {
      const fileDb = openWalDatabase();
      const realBackup = fileDb.backup.bind(fileDb);
      const backupSpy = vi.spyOn(fileDb, 'backup').mockImplementation((async destination => {
        const metadata = await realBackup(destination);
        return { ...metadata, remainingPages: 1 };
      }) as Database.Database['backup']);

      try {
        await captureCreateFailure(fileDb, 'backup-incomplete');
        expectNoAttemptResidue();
      } finally {
        backupSpy.mockRestore();
        fileDb.close();
      }
    });

    it('removes the current attempt after destination page size mismatch', async () => {
      const fileDb = openWalDatabase();
      const realPragma = Database.prototype.pragma;
      const pragmaSpy = vi.spyOn(Database.prototype, 'pragma').mockImplementation(function (
        this: Database.Database,
        source: string,
        options?: Database.PragmaOptions
      ) {
        if (
          source === 'page_size' &&
          partialNamePattern.test(basename(this.name))
        ) {
          return 8192;
        }
        return realPragma.call(this, source, options);
      });

      try {
        await captureCreateFailure(fileDb, 'backup-validation-failed');
        expectNoAttemptResidue();
      } finally {
        pragmaSpy.mockRestore();
        fileDb.close();
      }
    });

    it.each([
      ['journal mode switch throws', () => {
        throw new Error('raw journal mode path leak');
      }],
      ['journal mode remains wal', () => 'wal'],
    ])('removes the current attempt when %s', async (_name, journalResult) => {
      const fileDb = openWalDatabase();
      const realPragma = Database.prototype.pragma;
      const pragmaSpy = vi.spyOn(Database.prototype, 'pragma').mockImplementation(function (
        this: Database.Database,
        source: string,
        options?: Database.PragmaOptions
      ) {
        if (
          (source === 'journal_mode = DELETE' || source === 'journal_mode') &&
          partialNamePattern.test(basename(this.name))
        ) {
          return journalResult();
        }
        return realPragma.call(this, source, options);
      });

      try {
        await captureCreateFailure(fileDb, 'backup-validation-failed');
        expectNoAttemptResidue();
      } finally {
        pragmaSpy.mockRestore();
        fileDb.close();
      }
    });

    it('removes the current attempt after full integrity validation fails', async () => {
      const fileDb = openWalDatabase();
      const realPragma = Database.prototype.pragma;
      const pragmaSpy = vi.spyOn(Database.prototype, 'pragma').mockImplementation(function (
        this: Database.Database,
        source: string,
        options?: Database.PragmaOptions
      ) {
        if (source === 'integrity_check' && partialNamePattern.test(basename(this.name))) {
          return [{ integrity_check: 'row 1 missing from index' }];
        }
        return realPragma.call(this, source, options);
      });

      try {
        await captureCreateFailure(fileDb, 'backup-validation-failed');
        expectNoAttemptResidue();
      } finally {
        pragmaSpy.mockRestore();
        fileDb.close();
      }
    });

    it('publishes the copy without integrity_check when the caller checks it later (#1802)', async () => {
      const fileDb = openWalDatabase();
      fileDb.exec("CREATE TABLE memory_item (id TEXT); INSERT INTO memory_item VALUES ('m1');");
      const pragmaSpy = vi.spyOn(Database.prototype, 'pragma');

      try {
        const result = await backupManager.createBackup(fileDb, undefined, { skipIntegrityCheck: true });

        expect(result.integrityCheck).toBe('skipped');
        expect(pragmaSpy.mock.calls.map(([source]) => source)).not.toContain('integrity_check');
        const copy = new Database(result.backupPath, { readonly: true });
        try {
          expect(copy.pragma('integrity_check', { simple: true })).toBe('ok');
          expect(copy.prepare('SELECT count(*) AS c FROM memory_item').get()).toEqual({ c: 1 });
        } finally {
          copy.close();
        }
      } finally {
        pragmaSpy.mockRestore();
        fileDb.close();
      }
    });

    it('removes the current attempt after backup checkpoint fails', async () => {
      const fileDb = openWalDatabase();
      const realPragma = Database.prototype.pragma;
      const pragmaSpy = vi.spyOn(Database.prototype, 'pragma').mockImplementation(function (
        this: Database.Database,
        source: string,
        options?: Database.PragmaOptions
      ) {
        if (source === 'wal_checkpoint(TRUNCATE)' && partialNamePattern.test(basename(this.name))) {
          return [{ busy: 1, log: 1, checkpointed: 0 }];
        }
        return realPragma.call(this, source, options);
      });

      try {
        await captureCreateFailure(fileDb, 'backup-checkpoint-incomplete');
        expectNoAttemptResidue();
      } finally {
        pragmaSpy.mockRestore();
        fileDb.close();
      }
    });

    it('fails safely when an attempt sidecar cannot be removed after validation', async () => {
      const fileDb = openWalDatabase();
      const realClose = Database.prototype.close;
      const realUnlinkSync = fs.unlinkSync.bind(fs);
      let failedSidecar = false;
      const closeSpy = vi.spyOn(Database.prototype, 'close').mockImplementation(function (this: Database.Database) {
        const path = this.name;
        const result = realClose.call(this);
        if (partialNamePattern.test(basename(path))) {
          writeFileSync(`${path}-wal`, 'wal');
          writeFileSync(`${path}-shm`, 'shm');
        }
        return result;
      });
      const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation(((path) => {
        if (!failedSidecar && String(path).endsWith('-wal')) {
          failedSidecar = true;
          const error = new Error('sidecar unlink denied') as NodeJS.ErrnoException;
          error.code = 'EACCES';
          throw error;
        }
        return realUnlinkSync(path);
      }) as typeof fs.unlinkSync);

      try {
        await captureCreateFailure(fileDb, 'backup-sidecar-cleanup-failed');
        expectNoAttemptResidue();
      } finally {
        closeSpy.mockRestore();
        unlinkSpy.mockRestore();
        fileDb.close();
      }
    });

    it('removes the current attempt after file sync fails', async () => {
      const fileDb = openWalDatabase();
      const fsyncSpy = vi.spyOn(fs, 'fsyncSync').mockImplementation(() => {
        throw new Error('raw fsync path leak');
      });

      try {
        await captureCreateFailure(fileDb, 'backup-fsync-failed');
        expectNoAttemptResidue();
      } finally {
        fsyncSpy.mockRestore();
        fileDb.close();
      }
    });

    it('refuses a completed-name collision without overwriting it', async () => {
      const fileDb = openWalDatabase();
      const isoSpy = vi.spyOn(Date.prototype, 'toISOString')
        .mockReturnValue('2026-08-23T00:00:00.000Z');
      const completed = join(
        backupsDir,
        'memory-backup-2.0-2026-08-23T00-00-00-000Z.db'
      );
      writeFileSync(completed, 'existing');

      try {
        await captureCreateFailure(fileDb, 'backup-collision');
        expect(readFileSync(completed, 'utf8')).toBe('existing');
        expect(backupDirectoryNames().filter(name => name.includes('partial'))).toEqual([]);
      } finally {
        isoSpy.mockRestore();
        fileDb.close();
      }
    });

    it('removes both link names when post-link partial unlink fails', async () => {
      const fileDb = openWalDatabase();
      const realUnlinkSync = fs.unlinkSync.bind(fs);
      let failedPartial = false;
      const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation(((path) => {
        if (!failedPartial && partialNamePattern.test(basename(String(path)))) {
          failedPartial = true;
          const error = new Error('partial unlink denied') as NodeJS.ErrnoException;
          error.code = 'EACCES';
          throw error;
        }
        return realUnlinkSync(path);
      }) as typeof fs.unlinkSync);

      try {
        await captureCreateFailure(fileDb, 'backup-post-link-cleanup-failed');
        expectNoAttemptResidue();
      } finally {
        unlinkSpy.mockRestore();
        fileDb.close();
      }
    });

    it('classifies SQLITE_CANTOPEN with unwritable backup dir as backup-permission-denied (#963)', async () => {
      const fileDb = openWalDatabase();
      chmodSync(backupsDir, 0o500);
      const cantOpenError = Object.assign(new Error('unable to open database file'), {
        code: 'SQLITE_CANTOPEN',
      });
      const backupSpy = vi.spyOn(fileDb, 'backup').mockRejectedValue(cantOpenError);

      try {
        await captureCreateFailure(fileDb, 'backup-permission-denied');
      } finally {
        backupSpy.mockRestore();
        chmodSync(backupsDir, 0o700);
        fileDb.close();
      }
    });

    it('keeps backup-write-failed when SQLITE_CANTOPEN but backup dir is writable (#963)', async () => {
      const fileDb = openWalDatabase();
      const cantOpenError = Object.assign(new Error('unable to open database file'), {
        code: 'SQLITE_CANTOPEN',
      });
      const backupSpy = vi.spyOn(fileDb, 'backup').mockRejectedValue(cantOpenError);

      try {
        await captureCreateFailure(fileDb, 'backup-write-failed');
      } finally {
        backupSpy.mockRestore();
        fileDb.close();
      }
    });

    it('keeps backup-write-failed when SQLITE_CANTOPEN and backup dir was removed (#963)', async () => {
      const fileDb = openWalDatabase();
      const cantOpenError = Object.assign(new Error('unable to open database file'), {
        code: 'SQLITE_CANTOPEN',
      });
      const backupSpy = vi.spyOn(fileDb, 'backup').mockImplementation((async () => {
        rmSync(backupsDir, { recursive: true, force: true });
        throw cantOpenError;
      }) as unknown as Database.Database['backup']);

      try {
        await captureCreateFailure(fileDb, 'backup-write-failed');
      } finally {
        backupSpy.mockRestore();
        fileDb.close();
      }
    });

    it('classifies SQLITE_READONLY_DIRECTORY as source-dir-unwritable (#1001)', async () => {
      const fileDb = openWalDatabase();
      const readOnlyDirError = Object.assign(
        new Error('attempt to write a readonly database'),
        { code: 'SQLITE_READONLY_DIRECTORY' }
      );
      const backupSpy = vi.spyOn(fileDb, 'backup').mockRejectedValue(readOnlyDirError);

      try {
        await captureCreateFailure(fileDb, 'source-dir-unwritable');
      } finally {
        backupSpy.mockRestore();
        fileDb.close();
      }
    });

    it('prefers source-dir-unwritable over backup-permission-denied (#1001)', async () => {
      const fileDb = openWalDatabase();
      chmodSync(backupsDir, 0o500);
      const readOnlyDirError = Object.assign(
        new Error('attempt to write a readonly database'),
        { code: 'SQLITE_READONLY_DIRECTORY' }
      );
      const backupSpy = vi.spyOn(fileDb, 'backup').mockRejectedValue(readOnlyDirError);

      try {
        await captureCreateFailure(fileDb, 'source-dir-unwritable');
      } finally {
        backupSpy.mockRestore();
        chmodSync(backupsDir, 0o700);
        fileDb.close();
      }
    });

    it('removes partial residue after SQLITE_READONLY_DIRECTORY (#1001)', async () => {
      const fileDb = openWalDatabase();
      const readOnlyDirError = Object.assign(
        new Error('attempt to write a readonly database'),
        { code: 'SQLITE_READONLY_DIRECTORY' }
      );
      const backupSpy = vi.spyOn(fileDb, 'backup').mockRejectedValue(readOnlyDirError);

      try {
        await captureCreateFailure(fileDb, 'source-dir-unwritable');
        expectNoAttemptResidue();
      } finally {
        backupSpy.mockRestore();
        fileDb.close();
      }
    });

    it('keeps backup-write-failed for SQLITE_BUSY (#963)', async () => {
      const fileDb = openWalDatabase();
      const busyError = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
      const backupSpy = vi.spyOn(fileDb, 'backup').mockRejectedValue(busyError);

      try {
        await captureCreateFailure(fileDb, 'backup-write-failed');
      } finally {
        backupSpy.mockRestore();
        fileDb.close();
      }
    });

    it('reports cleanup residue by basename when a failed attempt cannot be fully removed', async () => {
      const fileDb = openWalDatabase();
      const backupSpy = vi.spyOn(fileDb, 'backup').mockImplementation((async destination => {
        writeFileSync(String(destination), 'partial');
        throw new Error('raw write path leak');
      }) as Database.Database['backup']);
      const realUnlinkSync = fs.unlinkSync.bind(fs);
      let residueName = '';
      const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation(((path) => {
        if (partialNamePattern.test(basename(String(path)))) {
          residueName = basename(String(path));
          const error = new Error('partial cleanup denied') as NodeJS.ErrnoException;
          error.code = 'EACCES';
          throw error;
        }
        return realUnlinkSync(path);
      }) as typeof fs.unlinkSync);

      try {
        const error = await captureCreateFailure(fileDb, 'backup-write-failed');
        expect(error.message).toContain(residueName);
        expect(error.message).not.toContain(join(backupsDir, residueName));
        expect(backupDirectoryNames()).toEqual([residueName]);
      } finally {
        backupSpy.mockRestore();
        unlinkSpy.mockRestore();
        fileDb.close();
      }
    });

  });

  describe.skipIf(process.platform === 'win32')('file modes', () => {
    const modeOf = (path: string) => statSync(path).mode & 0o777;
    let umask: number;

    beforeEach(() => {
      umask = process.umask(0o002);
    });

    afterEach(() => {
      process.umask(umask);
    });

    it('makes the backup and a new backups folder no more open than the DB and its folder, whatever the umask', async () => {
      chmodSync(testRoot, 0o750);
      const freshBackupsDir = join(testRoot, 'fresh-backups');
      const manager = new BackupManager(freshBackupsDir);
      const fileDb = new Database(dbPath);
      fileDb.pragma('journal_mode = WAL');
      fileDb.exec(`CREATE TABLE t (x); INSERT INTO t VALUES (1);`);
      chmodSync(dbPath, 0o600);
      try {
        const result = await manager.createBackup(fileDb, '2.0');
        expect(modeOf(result.backupPath)).toBe(0o600);
        expect(fs.readdirSync(freshBackupsDir)).toEqual([basename(result.backupPath)]);
      } finally {
        fileDb.close();
      }
      expect(modeOf(freshBackupsDir)).toBe(0o750);
    });

    it('keeps the backup no more open than the DB when the pre-created file is gone', async () => {
      const fileDb = new Database(dbPath);
      fileDb.exec(`CREATE TABLE t (x); INSERT INTO t VALUES (1);`);
      chmodSync(dbPath, 0o600);
      const original = fileDb.backup.bind(fileDb);
      const backupSpy = vi.spyOn(fileDb, 'backup').mockImplementation(async (destination, options) => {
        // 미리 만든 파일이 없는 경우
        rmSync(destination as string, { force: true });
        return original(destination as string, options);
      });
      try {
        const result = await backupManager.createBackup(fileDb, '2.0');
        expect(modeOf(result.backupPath)).toBe(0o600);
      } finally {
        backupSpy.mockRestore();
        fileDb.close();
      }
    });

    it('leaves the DB as it is when asked to restore the DB onto itself', async () => {
      const fileDb = new Database(dbPath);
      fileDb.exec(`CREATE TABLE t (x); INSERT INTO t VALUES (42);`);
      fileDb.close();
      const before = readFileSync(dbPath);

      await backupManager.restoreBackup(dbPath, dbPath);

      expect(readFileSync(dbPath).equals(before)).toBe(true);
    });

    it('keeps the DB mode when restoring a backup with a different mode', async () => {
      writeFileSync(dbPath, 'current');
      chmodSync(dbPath, 0o600);
      const oldBackup = join(backupsDir, 'memory-backup-old.db');
      writeFileSync(oldBackup, 'restored');
      chmodSync(oldBackup, 0o644);

      await backupManager.restoreBackup(oldBackup, dbPath);

      expect(readFileSync(dbPath, 'utf8')).toBe('restored');
      expect(modeOf(dbPath)).toBe(0o600);
      const kept = fs.readdirSync(testRoot).filter(name => name.startsWith('memory.db.old-'));
      expect(kept).toHaveLength(1);
      expect(modeOf(join(testRoot, kept[0]!))).toBe(0o600);
    });
  });

  describe('restoreBackup', () => {
    it('존재하지 않는 백업 파일 복원 시 에러를 발생시켜야 함', async () => {
      // When & Then: 존재하지 않는 백업 파일 복원 시 에러 발생
      try {
        await backupManager.restoreBackup('/nonexistent/backup.db', dbPath);
        // 에러가 발생하지 않으면 테스트 실패
        expect(true).toBe(false);
      } catch (error) {
        // 에러가 발생해야 함
        expect(error).toBeDefined();
      }
    });
  });

  describe('ensureBackupsDirectory', () => {
    it('does not expose backup directory absolute path when directory creation fails (#963)', () => {
      const blockedRoot = mkdtempSync(join(tmpdir(), 'memento-backup-blocked-'));
      const parentFile = join(blockedRoot, 'blocked');
      writeFileSync(parentFile, 'not a directory');
      const blockedBackupsDir = join(parentFile, 'backups');

      try {
        expect(() => new BackupManager(blockedBackupsDir)).toThrow(/backup-dir-unavailable/);
        try {
          new BackupManager(blockedBackupsDir);
        } catch (error) {
          expect(error).toBeInstanceOf(Error);
          expect((error as Error).message).not.toContain(blockedRoot);
        }
      } finally {
        rmSync(blockedRoot, { recursive: true, force: true });
      }
    });
  });

  describe('getBackupsDirectory', () => {
    it('백업 디렉토리 경로를 반환해야 함', () => {
      // When: 백업 디렉토리 경로 조회
      const dir = backupManager.getBackupsDirectory();

      // Then: 디렉토리 경로가 반환되어야 함
      expect(dir).toBeDefined();
      expect(typeof dir).toBe('string');
      expect(dir).toBe(backupsDir);
    });
  });

  describe('cleanupBackups', () => {
    const now = new Date('2026-08-23T00:00:00.000Z');

    function writeBackup(name: string, size: number): string {
      const path = join(backupsDir, name);
      writeFileSync(path, 'x'.repeat(size));
      return path;
    }

    function expectInvariants(report: Awaited<ReturnType<BackupManager['cleanupBackups']>>): void {
      expect(report.inspectedCount).toBe(report.selectedCount + report.ignoredCount);
      expect(report.artifacts).toHaveLength(report.selectedCount);
    }

    function backupDirectoryNames(): string[] {
      return fs.readdirSync(backupsDir).sort();
    }

    it('reconciles preview, apply, and second apply for 6900 tiny backlog artifacts', async () => {
      const counts = {
        expiredAutomatic: 6835,
        currentAutomatic: 20,
        operator: 6,
        zeroByte: 9,
        sidecar: 16,
      } as const;
      expect(Object.values(counts).reduce((sum, count) => sum + count, 0)).toBe(6886);

      const automaticName = (version: string, base: string, index: number): string => {
        const stamp = new Date(Date.parse(base) + index).toISOString().replace(/[:.]/g, '-');
        return `memory-backup-${version}-${stamp}.db`;
      };
      const operatorName = (base: string, index: number): string => {
        const stamp = new Date(Date.parse(base) + index).toISOString().replace(/[:.]/g, '-');
        return `memory-backup-${stamp}.db`;
      };
      const sumLstatBytes = (names: string[]): number =>
        names.reduce((sum, name) => sum + fs.lstatSync(join(backupsDir, name)).size, 0);
      const reasonCounts = (artifacts: Awaited<ReturnType<BackupManager['cleanupBackups']>>['artifacts']) =>
        artifacts.reduce<Record<string, number>>((totals, artifact) => {
          totals[artifact.reason] = (totals[artifact.reason] ?? 0) + 1;
          return totals;
        }, {});

      const expiredAutomatic = Array.from({ length: counts.expiredAutomatic }, (_, index) =>
        automaticName('2.0', '2026-06-01T00:00:00.000Z', index)
      );
      const currentAutomatic = Array.from({ length: counts.currentAutomatic }, (_, index) =>
        automaticName('2.0', '2026-08-01T00:00:00.000Z', index)
      );
      const operator = Array.from({ length: counts.operator }, (_, index) =>
        operatorName('2026-06-01T00:00:00.000Z', index)
      );
      const zeroByteAutomatic = Array.from({ length: 5 }, (_, index) =>
        automaticName('2.0', '2026-08-02T00:00:00.000Z', index)
      );
      const zeroByteOperator = Array.from({ length: 4 }, (_, index) =>
        operatorName('2026-08-02T00:00:00.000Z', index)
      );
      const zeroByte = [...zeroByteAutomatic, ...zeroByteOperator];
      const sidecar = Array.from({ length: counts.sidecar }, (_, index) => {
        const suffix = index % 2 === 0 ? '-wal' : '-shm';
        return `${automaticName('2.0', '2026-06-02T00:00:00.000Z', index)}${suffix}`;
      });

      for (const name of [...expiredAutomatic, ...currentAutomatic, ...operator, ...sidecar]) {
        writeBackup(name, 1);
      }
      for (const name of zeroByte) {
        writeBackup(name, 0);
      }

      expect(sumLstatBytes(expiredAutomatic)).toBe(6835);
      expect(sumLstatBytes(currentAutomatic)).toBe(20);
      expect(sumLstatBytes(operator)).toBe(6);
      expect(sumLstatBytes(zeroByte)).toBe(0);
      expect(sumLstatBytes(sidecar)).toBe(16);
      expect(sumLstatBytes(backupDirectoryNames())).toBe(6835 + 20 + 6 + 16);

      const preview = await backupManager.cleanupBackups({ mode: 'preview', now });
      const apply = await backupManager.cleanupBackups({ mode: 'apply', now });
      const secondApply = await backupManager.cleanupBackups({ mode: 'apply', now });

      expect(preview.selectedCount).toBe(6835 + 9 + 16);
      expect(preview.selectedBytes).toBe(6835 + 16);
      expect(preview.inspectedCount).toBe(6886);
      expect(preview.ignoredCount).toBe(20 + 6);
      expect(preview.artifacts).toHaveLength(preview.selectedCount);
      expect(reasonCounts(preview.artifacts)).toEqual({
        'expired-automatic': 6835,
        'orphaned-sidecar': 16,
        'zero-byte-backup': 9,
      });
      expect(apply.artifacts.map(item => [item.id, item.reason]).sort())
        .toEqual(preview.artifacts.map(item => [item.id, item.reason]).sort());
      expect(apply.selectedCount).toBe(apply.deletedCount);
      expect(apply.reclaimedBytes).toBe(6835 + 16);
      expect(apply.inspectedCount).toBe(apply.selectedCount + apply.ignoredCount);
      expect(apply.artifacts).toHaveLength(apply.selectedCount);
      expect(reasonCounts(apply.artifacts)).toEqual({
        'expired-automatic': 6835,
        'orphaned-sidecar': 16,
        'zero-byte-backup': 9,
      });
      expect(secondApply).toMatchObject({
        inspectedCount: 26,
        selectedCount: 0,
        deletedCount: 0,
        reclaimedBytes: 0,
        ignoredCount: 26,
      });
      expect(secondApply.artifacts).toEqual([]);
      expect(backupDirectoryNames()).toEqual([...currentAutomatic, ...operator].sort());
    });

    // #849: 생성 속도가 보존 기간을 압도하는 회귀 시나리오.
    //
    // 실측(2026-09-05) 자동 백업이 762개/일 생성돼 24일간 18,292개가 쌓였는데,
    // 전부 30일 보존 기간 이내라 기간 기준으로는 한 건도 선별되지 않았다.
    // #814/PR #818이 기간 상한만 넣어 재발한 지점이므로 개수 상한으로 묶는지 검증한다.
    it('bounds the directory by count when every automatic backup sits inside the retention window', async () => {
      const versionsPerRun = 40;
      const runs = 60;
      const total = versionsPerRun * runs;
      const keepCount = 200;

      // 보존 기간 안(now 기준 1~10일 전)에서만 생성한다. 기간 기준으로는 전부 살아남는다.
      const automatic: string[] = [];
      for (let run = 0; run < runs; run++) {
        const runStart = now.getTime() - (10 - (run % 10)) * 24 * 60 * 60 * 1000 + run * 1000;
        for (let version = 0; version < versionsPerRun; version++) {
          const stamp = new Date(runStart + version).toISOString().replace(/[:.]/g, '-');
          automatic.push(`memory-backup-${version + 2}.0-${stamp}.db`);
        }
      }
      expect(new Set(automatic).size).toBe(total);

      const operator = Array.from({ length: 3 }, (_, index) => {
        const stamp = new Date(now.getTime() - index * 1000).toISOString().replace(/[:.]/g, '-');
        return `memory-backup-${stamp}.db`;
      });

      for (const name of [...automatic, ...operator]) {
        writeBackup(name, 1);
      }

      // 개수 상한을 끄면 기간 기준만 남는데, 그것만으로는 아무것도 지우지 못한다 (재발 조건).
      const ageOnly = await backupManager.cleanupBackups({ mode: 'preview', now, keepCount: 0 });
      expect(ageOnly.selectedCount).toBe(0);
      expect(ageOnly.ignoredCount).toBe(total + operator.length);

      const preview = await backupManager.cleanupBackups({ mode: 'preview', now, keepCount });
      expectInvariants(preview);
      expect(preview.selectedCount).toBe(total - keepCount);
      expect(preview.artifacts.every(artifact => artifact.reason === 'surplus-automatic')).toBe(true);
      expect(backupDirectoryNames()).toHaveLength(total + operator.length);

      const apply = await backupManager.cleanupBackups({ mode: 'apply', now, keepCount });
      expect(apply.ok).toBe(true);
      expect(apply.deletedCount).toBe(total - keepCount);

      // 운영자 백업은 개수 상한 대상이 아니므로 그대로 남는다.
      const remaining = backupDirectoryNames();
      expect(remaining).toHaveLength(keepCount + operator.length);
      for (const name of operator) {
        expect(remaining).toContain(name);
      }

      // 남은 자동 백업은 최신 keepCount개여야 한다.
      // 파일명은 `memory-backup-<version>-<stamp>.db` 라 버전이 앞에 와서
      // 사전순과 시간순이 다르다. 타임스탬프를 뽑아 비교한다.
      const stampOf = (name: string): string =>
        name.replace(/^memory-backup-[^-]+-/, '').replace(/\.db$/, '');
      const newestAutomatic = [...automatic]
        .sort((a, b) => stampOf(b).localeCompare(stampOf(a)) || a.localeCompare(b))
        .slice(0, keepCount)
        .sort();
      expect(remaining.filter(name => !operator.includes(name))).toEqual(newestAutomatic);

      // 멱등: 상한 이내로 줄어든 뒤에는 더 선별하지 않는다.
      const secondApply = await backupManager.cleanupBackups({ mode: 'apply', now, keepCount });
      expect(secondApply.selectedCount).toBe(0);
      expect(backupDirectoryNames()).toHaveLength(keepCount + operator.length);
    });

    it('previews fixed filename retention without selecting operator backups or non-file children', async () => {
      const expiredAutomatic = 'memory-backup-2.0-2026-06-01T00-00-00-000Z.db';
      const inspectFailedAutomatic = 'memory-backup-2.0-2026-06-02T00-00-00-000Z.db';
      const boundaryAutomatic = 'memory-backup-2.0-2026-07-24T00-00-00-000Z.db';
      const currentAutomatic = 'memory-backup-2.0-2026-08-01T00-00-00-000Z.db';
      const futureAutomatic = 'memory-backup-2.0-2026-09-01T00-00-00-000Z.db';
      const operatorBackup = 'memory-backup-2026-06-01T00-00-00-000Z.db';
      const invalidTimestamp = 'memory-backup-2.0-2026-02-30T00-00-00-000Z.db';
      const directoryName = 'memory-backup-2.0-2026-05-01T00-00-00-000Z.db';
      const symlinkName = 'memory-backup-2.0-2026-05-02T00-00-00-000Z.db';

      writeBackup(expiredAutomatic, 5);
      const inspectFailedPath = writeBackup(inspectFailedAutomatic, 7);
      writeBackup(boundaryAutomatic, 3);
      writeBackup(currentAutomatic, 3);
      writeBackup(futureAutomatic, 3);
      writeBackup(operatorBackup, 11);
      writeBackup(invalidTimestamp, 3);
      mkdirSync(join(backupsDir, directoryName));
      symlinkSync(join(backupsDir, expiredAutomatic), join(backupsDir, symlinkName));

      const realLstatSync = fs.lstatSync.bind(fs);
      const lstatSpy = vi.spyOn(fs, 'lstatSync').mockImplementation(((path: fs.PathLike) => {
        if (path === inspectFailedPath) {
          const error = new Error('EACCES') as NodeJS.ErrnoException;
          error.code = 'EACCES';
          throw error;
        }
        return realLstatSync(path);
      }) as typeof fs.lstatSync);
      const statSpy = vi.spyOn(fs, 'statSync');
      const realpathSpy = vi.spyOn(fs, 'realpathSync');

      try {
        const report = await backupManager.cleanupBackups({ now });

        expect(report).toMatchObject({
          ok: false,
          error: null,
          mode: 'preview',
          inspectedCount: 9,
          selectedCount: 2,
          selectedBytes: 5,
          deletedCount: 0,
          reclaimedBytes: 0,
          skippedCount: 0,
          failedCount: 1,
          ignoredCount: 7,
          artifacts: [
            { id: expiredAutomatic, status: 'selected', reason: 'expired-automatic', detail: null },
            { id: inspectFailedAutomatic, status: 'failed', reason: 'expired-automatic', detail: 'inspect-failed' },
          ],
        });
        expectInvariants(report);
        expect(report.artifacts.map(item => item.id)).not.toContain(operatorBackup);
        expect(report.artifacts.map(item => item.id)).not.toContain(directoryName);
        expect(report.artifacts.map(item => item.id)).not.toContain(symlinkName);
        expect(JSON.stringify(report)).not.toContain(testRoot);
        expect(statSpy).not.toHaveBeenCalled();
        expect(realpathSpy).not.toHaveBeenCalled();
      } finally {
        lstatSpy.mockRestore();
        statSpy.mockRestore();
        realpathSpy.mockRestore();
      }
    });

    describe('surplus-operator (#1043)', () => {
      function operatorName(index: number): string {
        const stamp = `2026-06-01T${String(index).padStart(2, '0')}-00-00-000Z`;
        return `memory-backup-${stamp}.db`;
      }

      it('selects the two oldest operator backups when twelve exist', async () => {
        const names = Array.from({ length: 12 }, (_, index) => operatorName(index));
        for (const name of names) {
          writeBackup(name, 100);
        }

        const preview = await backupManager.cleanupBackups({ mode: 'preview', now });

        expect(preview.selectedCount).toBe(2);
        expect(preview.artifacts.every(artifact => artifact.reason === 'surplus-operator')).toBe(true);
        expect(preview.artifacts.map(artifact => artifact.id).sort()).toEqual([
          operatorName(0),
          operatorName(1),
        ].sort());
      });

      it('does not select operator backups when operatorKeepCount is 0', async () => {
        const names = Array.from({ length: 12 }, (_, index) => operatorName(index));
        for (const name of names) {
          writeBackup(name, 100);
        }

        const preview = await backupManager.cleanupBackups({
          mode: 'preview',
          now,
          operatorKeepCount: 0,
        });

        expect(preview.selectedCount).toBe(0);
        expect(preview.artifacts.some(artifact => artifact.reason === 'surplus-operator')).toBe(false);
      });

      it('keeps automatic and operator retention independent', async () => {
        const automatic = Array.from({ length: 5 }, (_, index) => {
          const stamp = new Date(now.getTime() - index * 1000).toISOString().replace(/[:.]/g, '-');
          return `memory-backup-2.0-${stamp}.db`;
        });
        const operators = Array.from({ length: 12 }, (_, index) => operatorName(index));
        for (const name of [...automatic, ...operators]) {
          writeBackup(name, 1);
        }

        const preview = await backupManager.cleanupBackups({
          mode: 'preview',
          now,
          keepCount: 2,
          operatorKeepCount: 3,
        });

        expect(preview.artifacts.filter(artifact => artifact.reason === 'surplus-automatic')).toHaveLength(3);
        expect(preview.artifacts.filter(artifact => artifact.reason === 'surplus-operator')).toHaveLength(9);
      });

      it('is idempotent after apply', async () => {
        const names = Array.from({ length: 12 }, (_, index) => operatorName(index));
        for (const name of names) {
          writeBackup(name, 100);
        }

        const firstApply = await backupManager.cleanupBackups({ mode: 'apply', now });
        expect(firstApply.selectedCount).toBe(2);
        expect(firstApply.deletedCount).toBe(2);

        const secondApply = await backupManager.cleanupBackups({ mode: 'apply', now });
        expect(secondApply.selectedCount).toBe(0);
        expect(backupDirectoryNames()).toHaveLength(10);
      });

      it('prefers zero-byte-backup over surplus-operator for empty operator files', async () => {
        const names = Array.from({ length: 12 }, (_, index) => operatorName(index));
        for (const name of names) {
          writeBackup(name, 0);
        }

        const preview = await backupManager.cleanupBackups({ mode: 'preview', now });

        expect(preview.selectedCount).toBe(12);
        expect(preview.artifacts.every(artifact => artifact.reason === 'zero-byte-backup')).toBe(true);
        expect(preview.artifacts.some(artifact => artifact.reason === 'surplus-operator')).toBe(false);
      });
    });

    it('treats invalid runtime cleanup modes as preview and does not delete', async () => {
      const expiredAutomatic = 'memory-backup-2.0-2026-06-01T00-00-00-000Z.db';
      const expiredPath = writeBackup(expiredAutomatic, 5);

      const report = await backupManager.cleanupBackups({
        mode: 'dry-run',
        now,
      } as Parameters<BackupManager['cleanupBackups']>[0]);

      expect(report).toMatchObject({
        ok: true,
        mode: 'preview',
        selectedCount: 1,
        selectedBytes: 5,
        deletedCount: 0,
        reclaimedBytes: 0,
        artifacts: [
          { id: expiredAutomatic, status: 'selected', reason: 'expired-automatic', detail: null },
        ],
      });
      expectInvariants(report);
      expect(existsSync(expiredPath)).toBe(true);
    });

    it('applies cleanup with per-file ENOENT and unlink-failure reconciliation', async () => {
      const missingCandidate = 'memory-backup-2.0-2026-06-01T00-00-00-000Z.db';
      const unlinkFailureCandidate = 'memory-backup-2.0-2026-06-02T00-00-00-000Z.db';
      const deletedCandidate = 'memory-backup-2.0-2026-06-03T00-00-00-000Z.db';

      const missingPath = writeBackup(missingCandidate, 4);
      const unlinkFailurePath = writeBackup(unlinkFailureCandidate, 5);
      const deletedPath = writeBackup(deletedCandidate, 6);
      writeBackup('memory-backup-2026-06-01T00-00-00-000Z.db', 13);
      writeBackup('memory-backup-2.0-2026-08-01T00-00-00-000Z.db', 3);

      const realLstatSync = fs.lstatSync.bind(fs);
      const realUnlinkSync = fs.unlinkSync.bind(fs);
      const lstatCalls = new Map<string, number>();
      const lstatSpy = vi.spyOn(fs, 'lstatSync').mockImplementation(((path: fs.PathLike) => {
        const key = String(path);
        const count = (lstatCalls.get(key) ?? 0) + 1;
        lstatCalls.set(key, count);
        if (key === missingPath && count === 2) {
          const error = new Error('ENOENT') as NodeJS.ErrnoException;
          error.code = 'ENOENT';
          throw error;
        }
        return realLstatSync(path);
      }) as typeof fs.lstatSync);
      const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation(((path: fs.PathLike) => {
        if (String(path) === unlinkFailurePath) {
          const error = new Error('EPERM') as NodeJS.ErrnoException;
          error.code = 'EPERM';
          throw error;
        }
        return realUnlinkSync(path);
      }) as typeof fs.unlinkSync);
      const statSpy = vi.spyOn(fs, 'statSync');
      const realpathSpy = vi.spyOn(fs, 'realpathSync');

      try {
        const report = await backupManager.cleanupBackups({ mode: 'apply', now });

        expect(report).toMatchObject({
          ok: false,
          mode: 'apply',
          selectedCount: 3,
          selectedBytes: 15,
          deletedCount: 1,
          reclaimedBytes: 6,
          skippedCount: 1,
          failedCount: 1,
          ignoredCount: 2,
          artifacts: [
            { id: missingCandidate, status: 'skipped', reason: 'expired-automatic', detail: 'missing-before-delete' },
            { id: unlinkFailureCandidate, status: 'failed', reason: 'expired-automatic', detail: 'delete-failed' },
            { id: deletedCandidate, status: 'deleted', reason: 'expired-automatic', detail: null },
          ],
        });
        expect(report.selectedCount).toBe(
          report.deletedCount + report.skippedCount + report.failedCount
        );
        expectInvariants(report);
        expect(JSON.stringify(report)).not.toContain(testRoot);
        expect(existsSync(missingPath)).toBe(true);
        expect(existsSync(unlinkFailurePath)).toBe(true);
        expect(existsSync(deletedPath)).toBe(false);
        expect(statSpy).not.toHaveBeenCalled();
        expect(realpathSpy).not.toHaveBeenCalled();
      } finally {
        lstatSpy.mockRestore();
        unlinkSpy.mockRestore();
        statSpy.mockRestore();
        realpathSpy.mockRestore();
      }
    });

    it('skips changed candidates and keeps applying later candidates', async () => {
      const changedCandidate = 'memory-backup-2.0-2026-06-01T00-00-00-000Z.db';
      const deletedCandidate = 'memory-backup-2.0-2026-06-02T00-00-00-000Z.db';
      const changedPath = writeBackup(changedCandidate, 4);
      const deletedPath = writeBackup(deletedCandidate, 6);

      const realLstatSync = fs.lstatSync.bind(fs);
      const lstatCalls = new Map<string, number>();
      const lstatSpy = vi.spyOn(fs, 'lstatSync').mockImplementation(((path: fs.PathLike) => {
        const key = String(path);
        const count = (lstatCalls.get(key) ?? 0) + 1;
        lstatCalls.set(key, count);
        if (key === changedPath && count === 2) {
          writeFileSync(changedPath, 'changed');
        }
        return realLstatSync(path);
      }) as typeof fs.lstatSync);

      try {
        const report = await backupManager.cleanupBackups({ mode: 'apply', now });

        expect(report).toMatchObject({
          ok: false,
          mode: 'apply',
          inspectedCount: 2,
          selectedCount: 2,
          selectedBytes: 10,
          deletedCount: 1,
          reclaimedBytes: 6,
          skippedCount: 1,
          failedCount: 0,
          ignoredCount: 0,
          artifacts: [
            { id: changedCandidate, status: 'skipped', reason: 'expired-automatic', detail: 'changed-before-delete' },
            { id: deletedCandidate, status: 'deleted', reason: 'expired-automatic', detail: null },
          ],
        });
        expect(report.selectedCount).toBe(
          report.deletedCount + report.skippedCount + report.failedCount
        );
        expectInvariants(report);
        expect(existsSync(changedPath)).toBe(true);
        expect(existsSync(deletedPath)).toBe(false);
      } finally {
        lstatSpy.mockRestore();
      }
    });

    it('returns a masked scan failure report when the backup directory cannot be enumerated', async () => {
      const backupsPathThatIsAFile = join(testRoot, 'not-a-directory');
      writeFileSync(backupsPathThatIsAFile, 'x');
      const managerWithScanFailure = new BackupManager(backupsPathThatIsAFile);

      const report = await managerWithScanFailure.cleanupBackups();

      expect(report).toMatchObject({
        ok: false,
        error: 'scan-failed',
        inspectedCount: 0,
        selectedCount: 0,
        artifacts: [],
      });
      expectInvariants(report);
      expect(JSON.stringify(report)).not.toContain(testRoot);
    });

    it('preserves crash-leftover completed and partial names during routine cleanup', async () => {
      const completed = writeBackup('memory-backup-2.0-2026-08-23T00-00-00-000Z.db', 8);
      const partialName = '.memory-backup-partial-00000000-0000-4000-8000-000000000000.db';
      const partial = join(backupsDir, partialName);
      linkSync(completed, partial);

      const report = await backupManager.cleanupBackups({ mode: 'apply', includeInterrupted: false, now });

      expect(report).toMatchObject({
        ok: true,
        selectedCount: 0,
        deletedCount: 0,
        ignoredCount: 2,
        artifacts: [],
      });
      expect(basename(completed)).not.toBe(partialName);
      expect(backupDirectoryNames()).toEqual([
        partialName,
        'memory-backup-2.0-2026-08-23T00-00-00-000Z.db',
      ]);
      expect(JSON.stringify(report)).not.toContain(testRoot);
    });

    it('selects only owned invalid artifacts across the destructive boundary', async () => {
      const zeroAutomatic = 'memory-backup-2.0-2026-08-01T00-00-00-000Z.db';
      const zeroOperator = 'memory-backup-2026-08-01T00-00-00-000Z.db';
      const completed = 'memory-backup-2.0-2026-08-02T00-00-00-000Z.db';
      const completedWal = `${completed}-wal`;
      const completedShm = `${completed}-shm`;
      const operatorSidecar = 'memory-backup-2026-08-02T00-00-00-000Z.db-wal';
      const partialName = '.memory-backup-partial-00000000-0000-4000-8000-000000000000.db';
      const partialWal = `${partialName}-wal`;
      const partialNearMiss = '.memory-backup-partial-00000000-0000-3000-8000-000000000000.db';
      const partialSidecarNearMiss = `${partialNearMiss}-wal`;
      const liveDbPath = join(backupsDir, 'memory.db');
      const symlinkName = 'memory-backup-2.0-2026-08-03T00-00-00-000Z.db-wal';
      const directoryName = 'memory-backup-2.0-2026-08-04T00-00-00-000Z.db-shm';
      const outsideTarget = join(testRoot, 'outside-target.db');

      writeBackup(zeroAutomatic, 0);
      writeBackup(zeroOperator, 0);
      writeBackup(completed, 5);
      writeBackup(completedWal, 7);
      writeBackup(completedShm, 11);
      writeBackup(operatorSidecar, 13);
      writeBackup(partialName, 17);
      writeBackup(partialWal, 19);
      writeBackup(partialNearMiss, 23);
      writeBackup(partialSidecarNearMiss, 29);
      writeFileSync(liveDbPath, 'live');
      writeFileSync(`${liveDbPath}-wal`, 'wal');
      writeFileSync(`${liveDbPath}-shm`, 'shm');
      writeFileSync(outsideTarget, 'outside');
      symlinkSync(outsideTarget, join(backupsDir, symlinkName));
      mkdirSync(join(backupsDir, directoryName));

      const routine = await backupManager.cleanupBackups({ mode: 'apply', includeInterrupted: false, now });
      const selectedReasons = routine.artifacts.map(item => item.reason);

      expect(selectedReasons).toEqual(expect.arrayContaining([
        'zero-byte-backup',
        'orphaned-sidecar',
      ]));
      expect(routine).toMatchObject({
        ok: true,
        selectedCount: 5,
        deletedCount: 5,
        selectedBytes: 31,
        reclaimedBytes: 31,
        ignoredCount: 10,
      });
      expect(routine.artifacts).toEqual([
        { id: zeroAutomatic, status: 'deleted', reason: 'zero-byte-backup', detail: null },
        { id: completedShm, status: 'deleted', reason: 'orphaned-sidecar', detail: null },
        { id: completedWal, status: 'deleted', reason: 'orphaned-sidecar', detail: null },
        { id: zeroOperator, status: 'deleted', reason: 'zero-byte-backup', detail: null },
        { id: operatorSidecar, status: 'deleted', reason: 'orphaned-sidecar', detail: null },
      ]);
      expect(existsSync(outsideTarget)).toBe(true);
      expect(existsSync(`${liveDbPath}-wal`)).toBe(true);
      expect(existsSync(`${liveDbPath}-shm`)).toBe(true);
      expect(existsSync(join(backupsDir, partialName))).toBe(true);
      expect(existsSync(join(backupsDir, partialWal))).toBe(true);
      expect(existsSync(join(backupsDir, partialNearMiss))).toBe(true);
      expect(existsSync(join(backupsDir, partialSidecarNearMiss))).toBe(true);
      expect(JSON.stringify(routine)).not.toContain(testRoot);

      const explicit = await backupManager.cleanupBackups({ mode: 'apply', includeInterrupted: true, now });

      expect(explicit.artifacts).toEqual([
        { id: partialName, status: 'deleted', reason: 'interrupted-attempt', detail: null },
        { id: partialWal, status: 'deleted', reason: 'orphaned-sidecar', detail: null },
      ]);
      expect(explicit).toMatchObject({
        ok: true,
        selectedCount: 2,
        deletedCount: 2,
        selectedBytes: 36,
        reclaimedBytes: 36,
      });
      expect(existsSync(join(backupsDir, partialNearMiss))).toBe(true);
      expect(existsSync(join(backupsDir, partialSidecarNearMiss))).toBe(true);
      expect(JSON.stringify(explicit)).not.toContain(testRoot);
    });

    it('revalidates type, size, mtime, and inode before deletion and continues afterward', async () => {
      const changedInodeCandidate = 'memory-backup-2.0-2026-06-01T00-00-00-000Z.db';
      const changedMtimeCandidate = 'memory-backup-2.0-2026-06-02T00-00-00-000Z.db';
      const changedSizeCandidate = 'memory-backup-2.0-2026-06-03T00-00-00-000Z.db';
      const changedTypeCandidate = 'memory-backup-2.0-2026-06-04T00-00-00-000Z.db';
      const disappearingCandidate = 'memory-backup-2.0-2026-06-05T00-00-00-000Z.db';
      const unlinkFailureCandidate = 'memory-backup-2.0-2026-06-06T00-00-00-000Z.db';
      const deletedCandidate = 'memory-backup-2.0-2026-06-07T00-00-00-000Z.db';
      const changedInodePath = writeBackup(changedInodeCandidate, 4);
      const changedMtimePath = writeBackup(changedMtimeCandidate, 5);
      const changedSizePath = writeBackup(changedSizeCandidate, 6);
      const changedTypePath = writeBackup(changedTypeCandidate, 7);
      const disappearingPath = writeBackup(disappearingCandidate, 8);
      const unlinkFailurePath = writeBackup(unlinkFailureCandidate, 9);
      const deletedPath = writeBackup(deletedCandidate, 10);

      const realLstatSync = fs.lstatSync.bind(fs);
      const realUnlinkSync = fs.unlinkSync.bind(fs);
      const lstatCalls = new Map<string, number>();
      const lstatSpy = vi.spyOn(fs, 'lstatSync').mockImplementation(((path: fs.PathLike) => {
        const key = String(path);
        const count = (lstatCalls.get(key) ?? 0) + 1;
        lstatCalls.set(key, count);
        if (count === 2) {
          if (key === changedInodePath) {
            const stats = realLstatSync(path);
            return {
              ...stats,
              isFile: () => true,
              ino: typeof stats.ino === 'bigint' ? stats.ino + 1n : stats.ino + 1,
            } as fs.Stats;
          } else if (key === changedMtimePath) {
            fs.utimesSync(changedMtimePath, new Date('2026-08-23T00:00:01.000Z'), new Date('2026-08-23T00:00:01.000Z'));
          } else if (key === changedSizePath) {
            writeFileSync(changedSizePath, 'changed');
          } else if (key === changedTypePath) {
            rmSync(changedTypePath);
            mkdirSync(changedTypePath);
          } else if (key === disappearingPath) {
            rmSync(disappearingPath);
          }
        }
        return realLstatSync(path);
      }) as typeof fs.lstatSync);
      const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation(((path: fs.PathLike) => {
        if (String(path) === unlinkFailurePath) {
          const error = new Error('EPERM') as NodeJS.ErrnoException;
          error.code = 'EPERM';
          throw error;
        }
        return realUnlinkSync(path);
      }) as typeof fs.unlinkSync);

      try {
        const report = await backupManager.cleanupBackups({ mode: 'apply', now });

        expect(report).toMatchObject({
          ok: false,
          mode: 'apply',
          inspectedCount: 7,
          selectedCount: 7,
          selectedBytes: 49,
          deletedCount: 1,
          reclaimedBytes: 10,
          skippedCount: 5,
          failedCount: 1,
          ignoredCount: 0,
        });
        expect(report.artifacts).toEqual([
          { id: changedInodeCandidate, status: 'skipped', reason: 'expired-automatic', detail: 'changed-before-delete' },
          { id: changedMtimeCandidate, status: 'skipped', reason: 'expired-automatic', detail: 'changed-before-delete' },
          { id: changedSizeCandidate, status: 'skipped', reason: 'expired-automatic', detail: 'changed-before-delete' },
          { id: changedTypeCandidate, status: 'skipped', reason: 'expired-automatic', detail: 'changed-before-delete' },
          { id: disappearingCandidate, status: 'skipped', reason: 'expired-automatic', detail: 'missing-before-delete' },
          { id: unlinkFailureCandidate, status: 'failed', reason: 'expired-automatic', detail: 'delete-failed' },
          { id: deletedCandidate, status: 'deleted', reason: 'expired-automatic', detail: null },
        ]);
        expect(report.artifacts).toContainEqual(expect.objectContaining({
          status: 'skipped',
          detail: 'changed-before-delete',
        }));
        expect(report.selectedCount).toBe(
          report.deletedCount + report.skippedCount + report.failedCount
        );
        expectInvariants(report);
        expect(existsSync(changedInodePath)).toBe(true);
        expect(existsSync(changedMtimePath)).toBe(true);
        expect(existsSync(changedSizePath)).toBe(true);
        expect(existsSync(changedTypePath)).toBe(true);
        expect(existsSync(disappearingPath)).toBe(false);
        expect(existsSync(unlinkFailurePath)).toBe(true);
        expect(existsSync(deletedPath)).toBe(false);
        expect(JSON.stringify(report)).not.toContain(testRoot);
      } finally {
        lstatSpy.mockRestore();
        unlinkSpy.mockRestore();
      }
    });
  });
});

describe('createBackupRestartGuard (#1041)', () => {
  it('진행이 단조 감소하면 통과시킨다', () => {
    const guard = createBackupRestartGuard(2);
    expect(() => {
      guard({ totalPages: 100, remainingPages: 80 });
      guard({ totalPages: 100, remainingPages: 40 });
      guard({ totalPages: 100, remainingPages: 0 });
    }).not.toThrow();
    expect(createBackupRestartGuard(2)({ totalPages: 100, remainingPages: 90 })).toBe(100);
  });

  it('재시작이 임계치 이하이면 통과시킨다', () => {
    const guard = createBackupRestartGuard(2);
    expect(() => {
      guard({ totalPages: 100, remainingPages: 50 });
      guard({ totalPages: 100, remainingPages: 100 }); // 재시작 1
      guard({ totalPages: 100, remainingPages: 60 });
      guard({ totalPages: 100, remainingPages: 100 }); // 재시작 2
      guard({ totalPages: 100, remainingPages: 10 });
    }).not.toThrow();
  });

  it('재시작이 임계치를 넘으면 backup-source-busy 로 실패한다', () => {
    const guard = createBackupRestartGuard(1);
    guard({ totalPages: 100, remainingPages: 50 });
    guard({ totalPages: 100, remainingPages: 100 }); // 재시작 1
    guard({ totalPages: 100, remainingPages: 60 });
    expect(() => guard({ totalPages: 100, remainingPages: 100 })).toThrow('backup-source-busy');
  });

  it('기본 임계치는 BACKUP_MAX_RESTARTS 다', () => {
    const guard = createBackupRestartGuard();
    expect(() => {
      for (let i = 0; i <= BACKUP_MAX_RESTARTS; i += 1) {
        guard({ totalPages: 100, remainingPages: 50 });
        guard({ totalPages: 100, remainingPages: 100 });
      }
    }).toThrow('backup-source-busy');
  });
});
