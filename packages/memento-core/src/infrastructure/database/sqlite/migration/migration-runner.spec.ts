/**
 * MigrationRunner 테스트
 * 마이그레이션 실행기 테스트
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { MigrationRunner } from './migration-runner.js';
import type { Migration, MigrationResult } from '../types.js';
import Database from 'better-sqlite3';
import type { CleanupReport } from './backup-manager.js';
import { BackupManager } from './backup-manager.js';
import { SchemaVersionManager } from './schema-version-manager.js';
import { DependencyValidator } from './dependency-validator.js';
import { MigrationLogger } from './migration-logger.js';
import { logger } from '../../../../shared/utils/logger.js';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * 테스트용 마이그레이션 구현
 */
class TestMigration implements Migration {
  version = '1.0';
  name = 'test-migration';
  description = 'Test migration for testing';

  async up(db: Database.Database): Promise<void> {
    db.exec(`
      CREATE TABLE IF NOT EXISTS test_table (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL
      )
    `);
  }

  async down(db: Database.Database): Promise<void> {
    db.exec('DROP TABLE IF EXISTS test_table');
  }

  async validateBefore(db: Database.Database): Promise<void> {
    // 테이블이 없어야 함
    const table = db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='test_table'
    `).get();
    if (table) {
      throw new Error('test_table already exists');
    }
  }

  async validateAfter(db: Database.Database): Promise<void> {
    // 테이블이 있어야 함
    const table = db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='test_table'
    `).get();
    if (!table) {
      throw new Error('test_table was not created');
    }
  }
}

const SCHEMA_VERSION_TABLE = `
  CREATE TABLE IF NOT EXISTS memento_schema_version (
    version TEXT PRIMARY KEY,
    applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    migration_name TEXT NOT NULL,
    checksum TEXT,
    applied_by TEXT DEFAULT 'system',
    description TEXT
  )
`;

const emptyApplyReport: CleanupReport = {
  ok: true,
  error: null,
  mode: 'apply',
  inspectedCount: 0,
  selectedCount: 0,
  selectedBytes: 0,
  deletedCount: 0,
  reclaimedBytes: 0,
  skippedCount: 0,
  failedCount: 0,
  ignoredCount: 0,
  artifacts: [],
};

function automaticBackupName(version: string, date: Date): string {
  return `memory-backup-${version}-${date.toISOString().replace(/[:.]/g, '-')}.db`;
}

function operatorBackupName(date: Date): string {
  return `memory-backup-${date.toISOString().replace(/[:.]/g, '-')}.db`;
}

function testMigrationWithUp(up: ReturnType<typeof vi.fn>): Migration {
  return {
    version: '1.0',
    name: 'test-migration',
    description: 'Test migration for testing',
    up,
    async down() {},
    async validateBefore() {},
    async validateAfter() {},
  };
}

describe('MigrationRunner', () => {
  let db: Database.Database;
  let runner: MigrationRunner;
  let testMigration: Migration;
  let fileDbDirs: string[] = [];

  beforeEach(() => {
    db = new Database(':memory:');
    db.exec(SCHEMA_VERSION_TABLE);
    runner = new MigrationRunner(db);
    testMigration = new TestMigration();
  });

  afterEach(() => {
    if (db) db.close();
    for (const dir of fileDbDirs) rmSync(dir, { recursive: true, force: true });
    fileDbDirs = [];
  });

  /** `:memory:` DB 는 백업이 없으므로, 백업 흐름 시험은 임시 파일 DB 로 db 와 runner 를 바꾼다 (#1866). */
  function useFileDatabase(): BackupManager {
    const dir = mkdtempSync(join(tmpdir(), 'memento-runner-file-db-'));
    fileDbDirs.push(dir);
    db.close();
    db = new Database(join(dir, 'memory.db'));
    db.exec(SCHEMA_VERSION_TABLE);
    runner = new MigrationRunner(db);
    const manager = runner.getBackupManager();
    if (!manager) throw new Error('file database must have a backup manager');
    return manager;
  }

  describe('runMigration', () => {
    it('마이그레이션을 실행해야 함', async () => {
      // When: 마이그레이션 실행 (메모리 DB는 백업 미지원)
      const result = await runner.runMigration(testMigration, { createBackup: false });

      // Then: 마이그레이션이 성공해야 함
      expect(result.success).toBe(true);
      expect(result.version).toBe('1.0');
      expect(result.name).toBe('test-migration');
      expect(result.startTime).toBeInstanceOf(Date);
      expect(result.endTime).toBeInstanceOf(Date);
    });

    it('마이그레이션 전 검증이 실패하면 up 을 실행하지 않아야 함', async () => {
      // Given: validateBefore 가 실패하는 마이그레이션
      const up = vi.fn();
      const migration: Migration = {
        ...testMigrationWithUp(up),
        async validateBefore() {
          throw new Error('before failed');
        },
      };

      // When: 마이그레이션 실행 (validate=true, createBackup=false)
      const result = await runner.runMigration(migration, { validate: true, createBackup: false });

      // Then: 실패하고 up 은 호출되지 않아야 함
      expect(result.success).toBe(false);
      expect(up).not.toHaveBeenCalled();
    });

    it('마이그레이션 후 검증이 실패하면 실패해야 함', async () => {
      // Given: validateAfter 가 실패하는 마이그레이션
      const migration: Migration = {
        ...testMigrationWithUp(vi.fn()),
        async validateAfter() {
          throw new Error('after failed');
        },
      };

      // When: 마이그레이션 실행 (validate=true, createBackup=false)
      const result = await runner.runMigration(migration, { validate: true, createBackup: false });

      // Then: 실패해야 함
      expect(result.success).toBe(false);
    });

    it('마이그레이션 후 검증을 수행해야 함', async () => {
      // When: 마이그레이션 실행 (validate=true, createBackup=false)
      const result = await runner.runMigration(testMigration, { validate: true, createBackup: false });

      // Then: 검증이 수행되고 성공해야 함
      expect(result.success).toBe(true);
      // 테이블이 생성되었는지 확인
      const table = db.prepare(`
        SELECT name FROM sqlite_master WHERE type='table' AND name='test_table'
      `).get();
      expect(table).toBeDefined();
    });

    it('스키마 버전을 기록해야 함', async () => {
      // When: 마이그레이션 실행 (createBackup=false)
      await runner.runMigration(testMigration, { createBackup: false });

      // Then: 스키마 버전이 기록되어야 함
      const versionManager = new SchemaVersionManager(db);
      const currentVersion = await versionManager.getCurrentVersion();
      expect(currentVersion).toBe('1.0');
    });

    it('마이그레이션이 실패하면 SQL ROLLBACK 으로 되돌리고 down() 은 부르지 않는다 (#1905)', async () => {
      // Given: 실패하는 마이그레이션
      // 클래스 인스턴스를 펼치면 prototype 의 validateBefore 가 빠져 up 전에 실패하므로 평범한 객체로 만든다.
      const down = vi.fn(async () => {});
      const failingMigration: Migration = {
        ...testMigrationWithUp(vi.fn().mockRejectedValue(new Error('Migration failed'))),
        down
      };

      // When: 마이그레이션 실행 (autoRollback=true, createBackup=false)
      const result = await runner.runMigration(failingMigration, { autoRollback: true, createBackup: false });

      // Then: down() 은 그 버전을 다른 실행기가 적용했을 때 남의 변경을 지우므로 부르지 않는다
      expect(result.success).toBe(false);
      expect(result.error).toBeDefined();
      expect(down).not.toHaveBeenCalled();
      expect(result.rollbackSuccess).toBe(true);
    });

    it('SQL ROLLBACK 이 실패하면 rollbackSuccess 를 false 로 남긴다', async () => {
      const failingMigration = testMigrationWithUp(vi.fn().mockRejectedValue(new Error('Migration failed')));
      const exec = db.exec.bind(db);
      vi.spyOn(db, 'exec').mockImplementation((sql: string) => {
        if (sql === 'ROLLBACK') throw new Error('rollback failed');
        return exec(sql);
      });

      const result = await runner.runMigration(failingMigration, { autoRollback: true, createBackup: false });
      exec('ROLLBACK');

      expect(result.success).toBe(false);
      expect(result.rollbackSuccess).toBe(false);
    });

    it('마이그레이션 실패 시 트랜잭션이 롤백되어야 함', async () => {
      // Given: 실패하는 마이그레이션
      const up = vi.fn(async () => {
        db.exec('CREATE TABLE IF NOT EXISTS test_table (id TEXT PRIMARY KEY)');
        throw new Error('Migration failed');
      });
      const failingMigration = testMigrationWithUp(up);

      // When: 마이그레이션 실행 (autoRollback=true, createBackup=false)
      await runner.runMigration(failingMigration, { autoRollback: true, createBackup: false });
      expect(up).toHaveBeenCalledTimes(1);

      // Then: 테이블이 생성되지 않아야 함 (롤백됨)
      const table = db.prepare(`
        SELECT name FROM sqlite_master WHERE type='table' AND name='test_table'
      `).get();
      expect(table).toBeUndefined();
    });

    it('skips a version another runner already recorded without a backup or up() (#1905)', async () => {
      const manager = useFileDatabase();
      const backup = vi.spyOn(manager, 'createBackup');
      const up = vi.fn(async () => {});
      const migration = testMigrationWithUp(up);
      db.prepare("INSERT INTO memento_schema_version (version, migration_name) VALUES (?, ?)").run(migration.version, migration.name);

      const result = await runner.runMigration(migration, { createBackup: true });

      expect(result).toMatchObject({ success: true, skipped: true });
      expect(backup).not.toHaveBeenCalled();
      expect(up).not.toHaveBeenCalled();
    });

    it('reports lockTimeout when another connection holds the write lock past busy_timeout (#1905)', async () => {
      useFileDatabase();
      db.pragma('journal_mode = WAL');
      const holder = new Database(db.name);
      try {
        holder.exec('BEGIN IMMEDIATE');
        db.pragma('busy_timeout = 50');

        const result = await runner.runMigration(testMigration, { createBackup: false });

        expect(result.success).toBe(false);
        expect(result.lockTimeout).toBe(true);
        expect(db.inTransaction).toBe(false);
      } finally {
        holder.exec('ROLLBACK');
        holder.close();
      }
    });

    it('writes migration logs next to the opened file database (#1866)', async () => {
      useFileDatabase();
      const logsDir = join(dirname(db.name), 'logs');

      const result = await runner.runMigration(testMigration, { createBackup: false });

      expect(result.success).toBe(true);
      const logs = readdirSync(logsDir);
      expect(logs).toHaveLength(1);
      expect(readFileSync(join(logsDir, logs[0]), 'utf8')).toContain(`데이터베이스 경로: ${db.name}`);
    });

    it('does not begin migration work when backup creation validation fails', async () => {
      const manager = useFileDatabase();
      const create = vi.spyOn(manager, 'createBackup').mockRejectedValue(new Error('backup-integrity-failed'));
      const exec = vi.spyOn(db, 'exec');
      const up = vi.fn(async (database: Database.Database) => {
        database.exec('CREATE TABLE should_not_exist (id TEXT PRIMARY KEY)');
      });

      try {
        const result = await runner.runMigration(testMigrationWithUp(up), { validate: false });

        expect(result.success).toBe(false);
        expect(result.error).toContain('backup-integrity-failed');
        expect(up).not.toHaveBeenCalled();
        expect(exec).not.toHaveBeenCalledWith('BEGIN TRANSACTION');
        expect(db.inTransaction).toBe(false);
      } finally {
        exec.mockRestore();
        create.mockRestore();
      }
    });

    it('runs retention cleanup after a successful backup without blocking migration on report failure', async () => {
      const manager = useFileDatabase();
      const create = vi.spyOn(manager, 'createBackup').mockResolvedValue({
        backupPath: 'memory-backup-1.0-2026-08-23T00-00-00-000Z.db',
        timestamp: new Date('2026-08-23T00:00:00.000Z'),
        size: 4096,
      });
      const cleanup = vi.spyOn(manager, 'cleanupBackups').mockResolvedValue({
        ...emptyApplyReport,
        ok: false,
        selectedCount: 2,
        failedCount: 1,
        skippedCount: 1,
        artifacts: [
          {
            id: 'memory-backup-1.0-2026-06-01T00-00-00-000Z.db',
            status: 'failed',
            reason: 'expired-automatic',
            detail: 'delete-failed',
          },
          {
            id: 'memory-backup-1.0-2026-06-02T00-00-00-000Z.db',
            status: 'deleted',
            reason: 'expired-automatic',
            detail: null,
          },
        ],
      });
      const warn = vi.spyOn(logger, 'warn');
      const up = vi.fn(async (database: Database.Database) => {
        database.exec('CREATE TABLE IF NOT EXISTS cleanup_order (id TEXT PRIMARY KEY)');
      });

      try {
        const result = await runner.runMigration(testMigrationWithUp(up), { validate: false });

        expect(create).toHaveBeenCalledOnce();
        expect(cleanup).toHaveBeenCalledWith({ mode: 'apply', includeInterrupted: false });
        expect(create.mock.invocationCallOrder[0]).toBeLessThan(cleanup.mock.invocationCallOrder[0]);
        expect(cleanup.mock.invocationCallOrder[0]).toBeLessThan(up.mock.invocationCallOrder[0]);
        expect(result.success).toBe(true);
        expect(up).toHaveBeenCalledOnce();
        expect(warn).toHaveBeenCalledWith('백업 보존 정리 미완료', {
          mode: 'apply',
          inspectedCount: 0,
          selectedCount: 2,
          failedCount: 1,
          skippedCount: 1,
          artifacts: [
            {
              id: 'memory-backup-1.0-2026-06-01T00-00-00-000Z.db',
              status: 'failed',
              reason: 'expired-automatic',
              detail: 'delete-failed',
            },
          ],
        });
      } finally {
        warn.mockRestore();
        create.mockRestore();
        cleanup.mockRestore();
      }
    });

    it('logs scan-failed retention cleanup reports with a safe pathless summary and still runs the migration', async () => {
      const manager = useFileDatabase();
      const unsafeBackupDir = '/tmp/memento secret root/backups';
      const create = vi.spyOn(manager, 'createBackup').mockResolvedValue({
        backupPath: 'memory-backup-1.0-2026-08-23T00-00-00-000Z.db',
        timestamp: new Date('2026-08-23T00:00:00.000Z'),
        size: 4096,
      });
      const cleanup = vi.spyOn(manager, 'cleanupBackups').mockResolvedValue({
        ...emptyApplyReport,
        ok: false,
        error: 'scan-failed',
      });
      const warn = vi.spyOn(logger, 'warn');
      const up = vi.fn(async (database: Database.Database) => {
        database.exec('CREATE TABLE IF NOT EXISTS cleanup_scan_failure (id TEXT PRIMARY KEY)');
      });

      try {
        const result = await runner.runMigration(testMigrationWithUp(up), { validate: false });

        expect(result.success).toBe(true);
        expect(up).toHaveBeenCalledOnce();
        expect(warn).toHaveBeenCalledWith('백업 보존 정리 미완료', {
          error: 'scan-failed',
          mode: 'apply',
          inspectedCount: 0,
          selectedCount: 0,
          failedCount: 0,
          skippedCount: 0,
          artifacts: [],
        });
        expect(JSON.stringify(warn.mock.calls)).not.toContain(unsafeBackupDir);
      } finally {
        warn.mockRestore();
        create.mockRestore();
        cleanup.mockRestore();
      }
    });

    it('logs thrown retention cleanup failures without full filesystem paths and still runs the migration', async () => {
      const manager = useFileDatabase();
      const leakedBackupPath = '/tmp/memento secret root/backups/memory-backup-1.0-2026-08-23T00-00-00-000Z.db';
      const leakedWindowsBackupPath = String.raw`C:\Users\memento secret root\backups\memory-backup-1.0-2026-08-22T00-00-00-000Z.db`;
      const create = vi.spyOn(manager, 'createBackup').mockResolvedValue({
        backupPath: 'memory-backup-1.0-2026-08-23T00-00-00-000Z.db',
        timestamp: new Date('2026-08-23T00:00:00.000Z'),
        size: 4096,
      });
      const cleanup = vi.spyOn(manager, 'cleanupBackups').mockRejectedValue(
        new Error(`EACCES: permission denied, unlink '${leakedBackupPath}' and '${leakedWindowsBackupPath}' token=abcdefghijklmnopqrstuvwxyz`)
      );
      const warn = vi.spyOn(logger, 'warn');
      const up = vi.fn(async (database: Database.Database) => {
        database.exec('CREATE TABLE IF NOT EXISTS cleanup_throw (id TEXT PRIMARY KEY)');
      });

      try {
        const result = await runner.runMigration(testMigrationWithUp(up), { validate: false });

        expect(result.success).toBe(true);
        expect(up).toHaveBeenCalledOnce();
        expect(warn).toHaveBeenCalledWith('백업 보존 정리 실패', {
          error: "EACCES: permission denied, unlink 'memory-backup-1.0-2026-08-23T00-00-00-000Z.db' and 'memory-backup-1.0-2026-08-22T00-00-00-000Z.db' token=[TOKEN]",
          errorName: 'Error',
        });
        expect(JSON.stringify(warn.mock.calls)).not.toContain(leakedBackupPath);
        expect(JSON.stringify(warn.mock.calls)).not.toContain('/tmp/memento secret root/backups');
        expect(JSON.stringify(warn.mock.calls)).not.toContain(leakedWindowsBackupPath);
        expect(JSON.stringify(warn.mock.calls)).not.toContain(String.raw`C:\Users\memento secret root\backups`);
      } finally {
        warn.mockRestore();
        create.mockRestore();
        cleanup.mockRestore();
      }
    });

    it('applies automatic retention in the opened file database sibling backups directory', async () => {
      const testRoot = mkdtempSync(join(tmpdir(), 'memento-migration-runner-'));
      const fileDbPath = join(testRoot, 'memory.db');
      const backupsDir = join(testRoot, 'backups');
      const expiredAutomatic = automaticBackupName('0.9', new Date(Date.now() - 31 * 24 * 60 * 60 * 1000));
      const currentAutomatic = automaticBackupName('0.9', new Date(Date.now() - 29 * 24 * 60 * 60 * 1000));
      const oldOperator = operatorBackupName(new Date(Date.now() - 90 * 24 * 60 * 60 * 1000));
      let fileDb: Database.Database | null = null;

      try {
        mkdirSync(backupsDir, { recursive: true });
        writeFileSync(join(backupsDir, expiredAutomatic), 'expired');
        writeFileSync(join(backupsDir, currentAutomatic), 'current');
        writeFileSync(join(backupsDir, oldOperator), 'operator');

        fileDb = new Database(fileDbPath);
        fileDb.exec(SCHEMA_VERSION_TABLE);
        fileDb.exec('CREATE TABLE source_data (id TEXT PRIMARY KEY)');
        fileDb.prepare('INSERT INTO source_data (id) VALUES (?)').run('seed');

        const fileRunner = new MigrationRunner(fileDb);
        const result = await fileRunner.runMigration({
          version: '1.0',
          name: 'file-db-cleanup',
          description: 'File database cleanup acceptance',
          async up(database) {
            database.exec('CREATE TABLE retained_after_cleanup (id TEXT PRIMARY KEY)');
          },
          async down(database) {
            database.exec('DROP TABLE IF EXISTS retained_after_cleanup');
          },
          async validateBefore() {},
          async validateAfter() {},
        });

        const names = readdirSync(backupsDir).sort();

        expect(result.success).toBe(true);
        expect(existsSync(join(backupsDir, expiredAutomatic))).toBe(false);
        expect(names).toContain(currentAutomatic);
        expect(names).toContain(oldOperator);
        expect(names.some(name => /^memory-backup-1\.0-\d{4}-\d{2}-\d{2}T/.test(name))).toBe(true);
      } finally {
        fileDb?.close();
        rmSync(testRoot, { recursive: true, force: true });
      }
    });
  });

  describe('runMigrations', () => {
    it('여러 마이그레이션을 순차적으로 실행해야 함', async () => {
      // Given: 여러 마이그레이션
      const migration1: Migration = {
        version: '1.0',
        name: 'migration-1',
        description: 'First migration',
        async up(db) {
          db.exec('CREATE TABLE IF NOT EXISTS table1 (id TEXT PRIMARY KEY)');
        },
        async down(db) {
          db.exec('DROP TABLE IF EXISTS table1');
        },
        async validateBefore() {},
        async validateAfter() {}
      };

      const migration2: Migration = {
        version: '2.0',
        name: 'migration-2',
        description: 'Second migration',
        async up(db) {
          db.exec('CREATE TABLE IF NOT EXISTS table2 (id TEXT PRIMARY KEY)');
        },
        async down(db) {
          db.exec('DROP TABLE IF EXISTS table2');
        },
        async validateBefore() {},
        async validateAfter() {}
      };

      // When: 여러 마이그레이션 실행 (createBackup=false)
      const results = await runner.runMigrations([migration1, migration2], { createBackup: false });

      // Then: 모든 마이그레이션이 성공해야 함
      expect(results.length).toBe(2);
      expect(results.every(r => r.success)).toBe(true);
      expect(results[0].version).toBe('1.0');
      expect(results[1].version).toBe('2.0');
    });

    it('마이그레이션 실패 시 이후 마이그레이션을 실행하지 않아야 함', async () => {
      // Given: 첫 번째 마이그레이션은 성공, 두 번째는 실패
      const migration1: Migration = {
        version: '1.0',
        name: 'migration-1',
        description: 'First migration',
        async up(db) {
          db.exec('CREATE TABLE IF NOT EXISTS table1 (id TEXT PRIMARY KEY)');
        },
        async down(db) {
          db.exec('DROP TABLE IF EXISTS table1');
        },
        async validateBefore() {},
        async validateAfter() {}
      };

      const failingMigration: Migration = {
        version: '2.0',
        name: 'migration-2',
        description: 'Failing migration',
        async up() {
          throw new Error('Migration failed');
        },
        async down() {},
        async validateBefore() {},
        async validateAfter() {}
      };

      // When: 여러 마이그레이션 실행 (createBackup=false)
      const results = await runner.runMigrations([migration1, failingMigration], { createBackup: false });

      // Then: 첫 번째는 성공, 두 번째는 실패
      expect(results.length).toBe(2);
      expect(results[0].success).toBe(true);
      expect(results[1].success).toBe(false);
    });

    function makeNopMigration(version: string): Migration {
      return {
        version,
        name: `migration-${version}`,
        description: `nop ${version}`,
        async up() {},
        async down() {},
        async validateBefore() {},
        async validateAfter() {},
      };
    }

    it('creates exactly one backup for a multi-version run when createBackup is true (#851)', async () => {
      const manager = useFileDatabase();
      const create = vi.spyOn(manager, 'createBackup').mockResolvedValue({
        backupPath: 'memory-backup-1.0-2026-09-06T00-00-00-000Z.db',
        timestamp: new Date('2026-09-06T00:00:00.000Z'),
        size: 4096,
      });
      const cleanup = vi.spyOn(manager, 'cleanupBackups').mockResolvedValue(emptyApplyReport);
      const migrations = Array.from({ length: 5 }, (_, i) => makeNopMigration(`${i + 1}.0`));

      try {
        const results = await runner.runMigrations(migrations, { createBackup: true, validate: false });

        expect(results).toHaveLength(5);
        expect(results.every((r) => r.success)).toBe(true);
        expect(create).toHaveBeenCalledTimes(1);
        expect(create).toHaveBeenCalledWith(db, '1.0');
        expect(cleanup).toHaveBeenCalledTimes(1);
        expect(cleanup).toHaveBeenCalledWith({ mode: 'apply', includeInterrupted: false });
      } finally {
        create.mockRestore();
        cleanup.mockRestore();
      }
    });

    it('creates no backup when every migration in the run is already recorded (#1905)', async () => {
      const manager = useFileDatabase();
      const backup = vi.spyOn(manager, 'createBackup');
      const up = vi.fn(async () => {});
      const migration = testMigrationWithUp(up);
      db.prepare("INSERT INTO memento_schema_version (version, migration_name) VALUES (?, ?)").run(migration.version, migration.name);

      const results = await runner.runMigrations([migration], { createBackup: true, autoRollback: true });

      expect(results).toEqual([expect.objectContaining({ success: true, skipped: true })]);
      expect(backup).not.toHaveBeenCalled();
      expect(up).not.toHaveBeenCalled();
    });

    it('creates zero backups for an empty run or when createBackup is false (#851)', async () => {
      const manager = useFileDatabase();
      const create = vi.spyOn(manager, 'createBackup').mockResolvedValue({
        backupPath: 'memory-backup-1.0-2026-09-06T00-00-00-000Z.db',
        timestamp: new Date('2026-09-06T00:00:00.000Z'),
        size: 4096,
      });

      try {
        await runner.runMigrations([], { createBackup: true });
        await runner.runMigrations([makeNopMigration('1.0')], { createBackup: false, validate: false });
        expect(create).not.toHaveBeenCalled();
      } finally {
        create.mockRestore();
      }
    });

    it('does not run any up when run-scoped backup creation fails (#851)', async () => {
      const manager = useFileDatabase();
      const create = vi.spyOn(manager, 'createBackup').mockRejectedValue(new Error('backup-integrity-failed'));
      const up1 = vi.fn(async () => {});
      const up2 = vi.fn(async () => {});
      const migrations: Migration[] = [
        { ...makeNopMigration('1.0'), up: up1 },
        { ...makeNopMigration('2.0'), up: up2 },
      ];

      try {
        const results = await runner.runMigrations(migrations, { createBackup: true, validate: false });

        expect(up1).not.toHaveBeenCalled();
        expect(up2).not.toHaveBeenCalled();
        expect(results).toHaveLength(1);
        expect(results[0].success).toBe(false);
        expect(results[0].error).toContain('backup-integrity-failed');
      } finally {
        create.mockRestore();
      }
    });

    it('creates one run-scoped backup even when a later migration fails (#851)', async () => {
      const manager = useFileDatabase();
      const create = vi.spyOn(manager, 'createBackup').mockResolvedValue({
        backupPath: 'memory-backup-1.0-2026-09-06T00-00-00-000Z.db',
        timestamp: new Date('2026-09-06T00:00:00.000Z'),
        size: 4096,
      });
      const cleanup = vi.spyOn(manager, 'cleanupBackups').mockResolvedValue(emptyApplyReport);
      const migration1 = makeNopMigration('1.0');
      const failing: Migration = {
        ...makeNopMigration('2.0'),
        async up() {
          throw new Error('Migration failed');
        },
      };

      try {
        const results = await runner.runMigrations([migration1, failing], {
          createBackup: true,
          validate: false,
          autoRollback: true,
        });

        expect(create).toHaveBeenCalledTimes(1);
        expect(cleanup).toHaveBeenCalledTimes(1);
        expect(results).toHaveLength(2);
        expect(results[0].success).toBe(true);
        expect(results[1].success).toBe(false);

        const versionManager = new SchemaVersionManager(db);
        const versions = await versionManager.getAllVersions();
        expect(versions.map((v) => v.version)).toEqual(['1.0']);
      } finally {
        create.mockRestore();
        cleanup.mockRestore();
      }
    });
  });

  describe('로깅 정책 통일 (console.* 제거)', () => {
    let loggerInfoSpy: ReturnType<typeof vi.spyOn>;
    let loggerErrorSpy: ReturnType<typeof vi.spyOn>;
    let consoleLogSpy: ReturnType<typeof vi.spyOn>;
    let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
    let mockMigrationLogger: MigrationLogger;

    beforeEach(() => {
      // Given: MigrationLogger 모킹 (console.log 사용 방지)
      mockMigrationLogger = {
        initializeLogFile: vi.fn(),
        info: vi.fn(),
        error: vi.fn(),
        warn: vi.fn(),
        debug: vi.fn(),
        logMigrationResult: vi.fn()
      } as unknown as MigrationLogger;
      
      // MigrationRunner에 모킹된 logger 주입
      runner = new MigrationRunner(db, mockMigrationLogger);

      // Given: Logger 스파이 설정
      loggerInfoSpy = vi.spyOn(logger, 'info');
      loggerErrorSpy = vi.spyOn(logger, 'error');
      
      // console.* 스파이 설정 (사용되지 않아야 함)
      consoleLogSpy = vi.spyOn(console, 'log');
      consoleErrorSpy = vi.spyOn(console, 'error');
    });

    afterEach(() => {
      // When: 테스트 후 정리
      vi.restoreAllMocks();
    });

    /**
     * Given: MigrationRunner가 표준 로거를 사용하도록 변경됨
     * When: 마이그레이션을 실행하면
     * Then: logger.info가 호출되어야 하고 console.log는 호출되지 않아야 함
     */
    it('마이그레이션 시작 시 logger.info를 사용해야 함', async () => {
      // Given: MigrationRunner가 표준 로거를 사용하도록 변경됨 (아직 구현되지 않음)
      // When: 마이그레이션 실행
      try {
        await runner.runMigration(testMigration, { createBackup: false });
      } catch (error) {
        // 마이그레이션 실패는 무시 (로깅 테스트 목적)
      }

      // Then: logger.info가 호출되어야 함
      expect(loggerInfoSpy).toHaveBeenCalled();
      
      // logger.info가 '마이그레이션 시작' 메시지로 호출되었는지 확인
      const infoCalls = loggerInfoSpy.mock.calls;
      const messages = infoCalls.map(call => call[0]);
      expect(messages.some(msg => typeof msg === 'string' && msg.includes('마이그레이션 시작'))).toBe(true);
      
      // console.log는 호출되지 않아야 함
      expect(consoleLogSpy).not.toHaveBeenCalled();
    });

    /**
     * Given: MigrationRunner가 표준 로거를 사용하도록 변경됨
     * When: 마이그레이션 중 정보성 메시지를 출력할 때
     * Then: logger.info가 적절한 메시지로 호출되어야 함
     */
    it('마이그레이션 진행 상황을 logger.info로 로깅해야 함', async () => {
      // Given: MigrationRunner가 표준 로거를 사용하도록 변경됨 (아직 구현되지 않음)
      // When: 마이그레이션 실행
      try {
        await runner.runMigration(testMigration, { createBackup: false });
      } catch (error) {
        // 마이그레이션 실패는 무시 (로깅 테스트 목적)
      }

      // Then: logger.info가 여러 번 호출되어야 함 (진행 상황 로깅)
      expect(loggerInfoSpy).toHaveBeenCalled();
      
      // 주요 진행 상황 메시지 확인
      const infoCalls = loggerInfoSpy.mock.calls;
      const messages = infoCalls.map(call => call[0]);
      
      // 마이그레이션 시작 메시지 확인
      expect(messages.some(msg => typeof msg === 'string' && msg.includes('마이그레이션 시작'))).toBe(true);
      
      // console.log는 호출되지 않아야 함
      expect(consoleLogSpy).not.toHaveBeenCalled();
    });

    /**
     * Given: MigrationRunner가 표준 로거를 사용하도록 변경됨
     * When: 마이그레이션 실패 시
     * Then: logger.error가 호출되어야 하고 console.error는 호출되지 않아야 함
     */
    it('마이그레이션 실패 시 logger.error를 사용해야 함', async () => {
      // Given: 실패하는 마이그레이션 (validateBefore는 통과, up()에서만 실패)
      const failingMigration: Migration = {
        ...testMigration,
        async validateBefore() {
          // 검증은 통과
        },
        async up() {
          throw new Error('Migration failed');
        }
      };

      // When: 마이그레이션 실행 (실패 예상, autoRollback=false로 설정하여 롤백 시도 안 함)
      const result = await runner.runMigration(failingMigration, { createBackup: false, autoRollback: false });

      // Then: 마이그레이션이 실패해야 함
      expect(result.success).toBe(false);
      
      // logger.error가 호출되어야 함
      expect(loggerErrorSpy).toHaveBeenCalled();
      
      const errorCalls = loggerErrorSpy.mock.calls;
      const messages = errorCalls.map(call => call[0]);
      expect(messages.some(msg => typeof msg === 'string' && msg.includes('마이그레이션'))).toBe(true);
      
      // console.error는 호출되지 않아야 함 (MigrationLogger 모킹으로 인해 호출되지 않음)
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    });

    /**
     * Given: MigrationRunner가 표준 로거를 사용하도록 변경됨
     * When: 마이그레이션 성공 시
     * Then: logger.info가 성공 메시지로 호출되어야 함
     */
    it('마이그레이션 성공 시 logger.info로 성공 메시지를 로깅해야 함', async () => {
      // Given: MigrationRunner가 표준 로거를 사용하도록 변경됨 (아직 구현되지 않음)
      // When: 마이그레이션 실행
      try {
        await runner.runMigration(testMigration, { createBackup: false });
      } catch (error) {
        // 마이그레이션 실패는 무시 (로깅 테스트 목적)
      }

      // Then: logger.info가 호출되어야 함 (마이그레이션이 성공하거나 진행 중일 수 있음)
      expect(loggerInfoSpy).toHaveBeenCalled();
      
      const infoCalls = loggerInfoSpy.mock.calls;
      const messages = infoCalls.map(call => call[0]);
      
      // 마이그레이션 관련 메시지 확인
      const hasMigrationMessage = messages.some(msg => 
        typeof msg === 'string' && 
        (msg.includes('마이그레이션') || msg.includes('Migration'))
      );
      
      expect(hasMigrationMessage).toBe(true);
      
      // console.log는 호출되지 않아야 함
      expect(consoleLogSpy).not.toHaveBeenCalled();
    });
  });
});
