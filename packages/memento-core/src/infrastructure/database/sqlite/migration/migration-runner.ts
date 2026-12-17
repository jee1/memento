/**
 * 마이그레이션 실행 엔진
 * 
 * 마이그레이션을 안전하게 실행하고, 실패 시 롤백을 수행합니다.
 */

import type Database from 'better-sqlite3';
import { createHash } from 'crypto';
import { basename, dirname, join } from 'node:path';
import { logger } from '../../../../shared/utils/logger.js';
import { PIIMasker } from '../../../../shared/utils/pii-masker.js';
import { BackupManager, type BackupResult } from './backup-manager.js';
import { MigrationLogger } from './migration-logger.js';
import { SchemaVersionManager } from './schema-version-manager.js';
import type { Migration, MigrationContext, MigrationOptions, MigrationResult } from './types.js';

function normalizeCleanupError(error: unknown): { message: string; name: string } {
  const masked = error instanceof Error
    ? PIIMasker.maskError(error)
    : { message: String(error), name: 'Error' };
  const pathBasename = (path: string): string => basename(path.replace(/\\/g, '/'));

  return {
    message: masked.message
      .replace(/(['"])([^'"]*[\\/][^'"]*)\1/g, (_match, quote: string, path: string) => `${quote}${pathBasename(path)}${quote}`)
      .replace(/(?:[A-Za-z]:)?[\\/][^\s'"]*[\\/][^\s'"]+/g, path => pathBasename(path)),
    name: masked.name,
  };
}

/**
 * 마이그레이션 실행기
 */
/** integrity_check 를 통과한 백업만 「검증된 사전 백업」으로 넘긴다. */
function verifiedPath(backup: BackupResult): string | null {
  return backup.integrityCheck === 'ok' ? backup.backupPath : null;
}

export class MigrationRunner {
  private backupManager: BackupManager | null;
  private versionManager: SchemaVersionManager;
  private logger: MigrationLogger;

  // 백업과 로그는 이 runner 가 연 DB 옆에 둔다. 설정의 기본 DB 옆에 두면 다른 DB 를 다룰 때
  // 그 DB 의 폴더(개발자의 ~/.memento 등)에 쓴다 (#1866). 파일이 없는 `:memory:` DB 는 디스크에 쓰지 않는다.
  constructor(private db: Database.Database, logger?: MigrationLogger) {
    const dbName = (this.db as Database.Database & { name?: string }).name;
    const dbDir = dbName && dbName !== ':memory:' ? dirname(dbName) : null;
    this.backupManager = dbDir ? new BackupManager(join(dbDir, 'backups')) : null;
    this.versionManager = new SchemaVersionManager(db);
    this.logger = logger ?? new MigrationLogger(dbDir ? join(dbDir, 'logs') : null, dbName ?? ':memory:');
  }

  /**
   * 마이그레이션 실행
   */
  async runMigration(
    migration: Migration,
    options: MigrationOptions = {},
    batchContext: MigrationContext = { verifiedBackupPath: null }
  ): Promise<MigrationResult> {
    const {
      createBackup = true,
      validate = true
    } = options;

    const result: MigrationResult = {
      version: migration.version,
      name: migration.name,
      success: false,
      startTime: new Date()
    };

    let backupPath: string | null = null;
    let context = batchContext;

    // 로그 파일 초기화
    this.logger.initializeLogFile(migration.version);

    try {
      const maskedMigrationName = PIIMasker.mask(migration.name).masked;
      this.logger.info(`마이그레이션 시작: ${maskedMigrationName} (v${migration.version})`);
      logger.info(`🚀 마이그레이션 시작: ${maskedMigrationName} (v${migration.version})`);

      // 남이 이미 올린 버전이면 백업도 만들지 않는다. 최종 확인은 아래 잠금 안에서 한다 (#1905).
      if (createBackup && await this.versionManager.isVersionApplied(migration.version)) {
        return this.finishSkipped(result);
      }

      // 1. 백업 생성. 되돌릴 수 없는 마이그레이션의 validateBefore 가 이 백업을 조건으로 본다 (#1903).
      if (createBackup) {
        const backup = await this.createBackupWithCleanup(migration.version);
        backupPath = backup.backupPath;
        context = { verifiedBackupPath: verifiedPath(backup) };
      }

      // 2. 쓰기 잠금. 같은 DB 를 올리는 다른 실행기와 한 번에 하나씩 돈다(busy_timeout 만큼 기다린다).
      //    잠금 안에서 기록을 다시 읽어, 남이 이미 올린 버전은 건너뛴다 (#1905).
      try {
        this.db.exec('BEGIN IMMEDIATE');
      } catch (lockError) {
        if ((lockError as { code?: string }).code?.startsWith('SQLITE_BUSY')) result.lockTimeout = true;
        throw lockError;
      }

      try {
        if (await this.versionManager.isVersionApplied(migration.version)) {
          this.db.exec('COMMIT');
          return this.finishSkipped(result);
        }

        // 3. 마이그레이션 전 검증
        if (validate) {
          this.logger.info('마이그레이션 전 검증 시작');
          logger.info('🔍 마이그레이션 전 검증 중...');
          await migration.validateBefore(this.db, context);
          this.logger.info('마이그레이션 전 검증 완료');
          logger.info('✅ 마이그레이션 전 검증 완료');
        }

        // 4. 마이그레이션 실행
        this.logger.info('마이그레이션 실행 시작');
        logger.info('📝 마이그레이션 실행 중...');
        await migration.up(this.db);
        this.logger.info('마이그레이션 실행 완료');
        logger.info('✅ 마이그레이션 실행 완료');

        // 5. 마이그레이션 후 검증
        if (validate) {
          const maskedValidationStartMsg = PIIMasker.mask('마이그레이션 후 검증 시작').masked;
          this.logger.info(maskedValidationStartMsg);
          logger.info('🔍 마이그레이션 후 검증 중...');
          await migration.validateAfter(this.db);
          const maskedValidationCompleteMsg = PIIMasker.mask('마이그레이션 후 검증 완료').masked;
          this.logger.info(maskedValidationCompleteMsg);
          logger.info('✅ 마이그레이션 후 검증 완료');
        }

        // 6. 스키마 버전 기록
        const checksum = this.calculateChecksum(migration);
        const maskedVersionStartMsg = PIIMasker.mask('스키마 버전 기록 시작').masked;
        this.logger.info(maskedVersionStartMsg);
        await this.versionManager.recordVersion({
          version: migration.version,
          appliedAt: new Date(),
          migrationName: migration.name,
          checksum,
          appliedBy: 'system',
          description: migration.description
        });
        const maskedVersionCompleteMsg = PIIMasker.mask('스키마 버전 기록 완료').masked;
        this.logger.info(maskedVersionCompleteMsg);

        // 7. 트랜잭션 커밋
        this.db.exec('COMMIT');
        this.logger.info('트랜잭션 커밋 완료');
        logger.info('✅ 트랜잭션 커밋 완료');

        result.success = true;
        result.endTime = new Date();
        this.logger.logMigrationResult(result);
        logger.info(`🎉 마이그레이션 성공: ${migration.name} (v${migration.version})`);

        return result;
      } catch (migrationError) {
        // 마이그레이션 실패: SQL ROLLBACK 이 이 실행의 변경을 모두 되돌린다. down() 과 기록 삭제는 부르지 않는다.
        // 그 버전을 다른 실행기가 적용했으면 남의 기록과 스키마를 지우기 때문이다 (#1905).
        const maskedMigrationError = migrationError instanceof Error ? PIIMasker.maskError(migrationError) : { message: String(migrationError), name: 'Error' };
        this.logger.error('마이그레이션 실행 실패', maskedMigrationError);
        logger.error('❌ 마이그레이션 실행 실패', { error: maskedMigrationError.message, errorName: maskedMigrationError.name });
        result.error = migrationError instanceof Error
          ? migrationError.message
          : String(migrationError);
        if (this.db.inTransaction) {
          try {
            this.db.exec('ROLLBACK');
            result.rollbackSuccess = true;
            this.logger.info('트랜잭션 롤백 완료');
            logger.info('↩️  트랜잭션 롤백 완료');
          } catch (rollbackError) {
            result.rollbackSuccess = false;
            const maskedRollbackError = rollbackError instanceof Error ? PIIMasker.maskError(rollbackError) : { message: String(rollbackError), name: 'Error' };
            this.logger.error('트랜잭션 롤백 실패', maskedRollbackError);
            logger.error('❌ 트랜잭션 롤백 실패', { error: maskedRollbackError.message, errorName: maskedRollbackError.name });
            const recoveryBackup = backupPath ?? context.verifiedBackupPath;
            if (recoveryBackup) {
              logger.error('⚠️  수동 복구가 필요합니다. 백업 파일(없으면 같은 폴더의 같은 버전 가운데 가장 새 파일로도 복구할 수 있습니다. 그 파일의 시각을 확인하세요)', { backupPath: PIIMasker.mask(recoveryBackup).masked });
            }
          }
        }

        result.endTime = new Date();
        this.logger.logMigrationResult(result);
        return result;
      }
    } catch (error) {
      result.error = error instanceof Error ? error.message : String(error);
      result.endTime = new Date();
      const maskedError = error instanceof Error ? PIIMasker.maskError(error) : { message: String(error), name: 'Error' };
      this.logger.error(result.lockTimeout ? '쓰기 잠금 대기 초과' : '마이그레이션 준비 실패', maskedError);
      this.logger.logMigrationResult(result);
      return result;
    }
  }

  private finishSkipped(result: MigrationResult): MigrationResult {
    logger.info(`⏭️  이미 적용된 마이그레이션 건너뜀: v${result.version}`);
    result.success = true;
    result.skipped = true;
    result.endTime = new Date();
    this.logger.logMigrationResult(result);
    return result;
  }

  /**
   * 여러 마이그레이션 순차 실행
   *
   * createBackup=true 이면 배치 시작 시점에 스냅샷 1개만 생성한다 (#851).
   */
  async runMigrations(
    migrations: Migration[],
    options: MigrationOptions = {}
  ): Promise<MigrationResult[]> {
    const results: MigrationResult[] = [];
    const createBackup = options.createBackup ?? true;

    if (migrations.length === 0) {
      return results;
    }

    const context: MigrationContext = { verifiedBackupPath: null };
    // 다른 실행기가 그사이 다 올렸으면 백업도 만들지 않는다 (#1905). 버전마다의 최종 확인은 runMigration 의 잠금 안에서 한다.
    const applied = new Set(await this.versionManager.getAppliedVersions());
    if (migrations.every(m => applied.has(m.version))) {
      return migrations.map(m => ({ version: m.version, name: m.name, success: true, skipped: true, startTime: new Date(), endTime: new Date() }));
    }
    if (createBackup) {
      const first = migrations[0]!;
      const startTime = new Date();
      try {
        context.verifiedBackupPath = verifiedPath(await this.createBackupWithCleanup(first.version));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        results.push({
          version: first.version,
          name: first.name,
          success: false,
          startTime,
          endTime: new Date(),
          error: message,
          backupFailed: true,
        });
        return results;
      }
    }

    const perMigrationOptions: MigrationOptions = {
      ...options,
      createBackup: false,
    };

    for (const migration of migrations) {
      const result = await this.runMigration(migration, perMigrationOptions, context);
      results.push(result);

      // 실패한 마이그레이션이 있고 autoRollback이 true인 경우 중단
      if (!result.success && options.autoRollback) {
        logger.error(`❌ 마이그레이션 실패로 인해 중단: ${migration.name} (v${migration.version})`);
        break;
      }
    }

    return results;
  }

  /**
   * 백업 생성 + 보존 정리(soft-fail). 성공 시 backupPath 반환.
   */
  private async createBackupWithCleanup(migrationVersion: string): Promise<BackupResult> {
    this.logger.info('백업 생성 시작');
    logger.info('💾 백업 생성 중...');
    if (!this.backupManager) {
      throw new Error('메모리 데이터베이스는 파일 백업을 지원하지 않습니다');
    }
    const backup = await this.backupManager.createBackup(this.db, migrationVersion);
    const backupPath = backup.backupPath;
    const maskedBackupPath = PIIMasker.mask(backupPath).masked;
    const maskedBackupData = PIIMasker.maskObject({ size: backup.size });
    this.logger.info(`백업 생성 완료: ${maskedBackupPath}`, maskedBackupData);
    logger.info(`✅ 백업 생성 완료: ${maskedBackupPath}`);
    try {
      const cleanup = await this.backupManager.cleanupBackups({
        mode: 'apply',
        includeInterrupted: false,
      });
      if (!cleanup.ok) {
        logger.warn('백업 보존 정리 미완료', {
          ...(cleanup.error ? { error: cleanup.error } : {}),
          mode: cleanup.mode,
          inspectedCount: cleanup.inspectedCount,
          selectedCount: cleanup.selectedCount,
          failedCount: cleanup.failedCount,
          skippedCount: cleanup.skippedCount,
          artifacts: cleanup.artifacts.filter(item => item.status !== 'deleted'),
        });
      }
    } catch (cleanupError) {
      const maskedCleanupError = normalizeCleanupError(cleanupError);
      logger.warn('백업 보존 정리 실패', {
        error: maskedCleanupError.message,
        errorName: maskedCleanupError.name,
      });
    }
    this.removeRepeatedBackups(backup);
    return backup;
  }

  /**
   * DB 가 그대로인 채 기동이 되풀이 실패하거나 도중에 죽어도 같은 백업이 쌓이지 않게, 백업 직후에 본다 (#1888).
   */
  private removeRepeatedBackups(backup: BackupResult): void {
    if (!verifiedPath(backup)) return;
    const busyTimeout = this.db.pragma('busy_timeout', { simple: true }) as number;
    try {
      // 정리는 기다리지 않는다. 잠금을 쥔 쪽이 있으면 바로 건너뛴다.
      this.db.pragma('busy_timeout = 0');
      // 다른 실행기가 마이그레이션 중이면 쓰기 잠금을 못 잡아 건너뛴다.
      const removed = this.db
        .transaction(() => this.backupManager?.removeOlderIdenticalBackups(backup.backupPath) ?? 0)
        .immediate();
      if (removed > 0) logger.info(`내용이 같은 이전 백업 ${removed}개를 지웠습니다`);
    } catch (error) {
      if ((error as { code?: string }).code?.startsWith('SQLITE_BUSY')) {
        logger.info('다른 연결이 쓰는 중이라 중복 백업 정리를 건너뜁니다');
        return;
      }
      const masked = normalizeCleanupError(error);
      logger.warn('중복 백업 정리 실패', { error: masked.message, errorName: masked.name });
    } finally {
      this.db.pragma(`busy_timeout = ${busyTimeout}`);
    }
  }

  /**
   * 마이그레이션 체크섬 계산
   */
  private calculateChecksum(migration: Migration): string {
    // 마이그레이션의 버전, 이름, 설명을 기반으로 체크섬 생성
    const content = `${migration.version}:${migration.name}:${migration.description || ''}`;
    return createHash('sha256').update(content).digest('hex');
  }

  /**
   * 백업 매니저 반환. `:memory:` DB 는 백업이 없어 null.
   */
  getBackupManager(): BackupManager | null {
    return this.backupManager;
  }
}
