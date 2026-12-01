import type Database from 'better-sqlite3';
import { DOCTOR_REPORT_HINT } from '../../../domains/telemetry/usage/usage-report.js';
import { log } from './init-log.js';
import { MigrationDetector } from './migration/migration-detector.js';
import { MigrationRunner } from './migration/migration-runner.js';

export async function migrateExistingDatabaseIfNeeded(db: Database.Database): Promise<void> {
  try {
    log('[MIG] 기존 데이터베이스 감지 - 마이그레이션 먼저 실행');
    const detector = new MigrationDetector();
    const detectionResult = await detector.detectPendingMigrations(db);

    if (detectionResult.pendingMigrations.length > 0) {
      log(`[PKG] 실행해야 할 마이그레이션 발견: ${detectionResult.pendingMigrations.length}개`);

      await runPendingMigrationsOrThrow(
        db,
        detectionResult.pendingMigrations.map(d => d.migration),
        (failCount, detail, nextStep) =>
          `기존 DB 마이그레이션 실패 (${failCount}건). ${nextStep} ${detail} ${DOCTOR_REPORT_HINT}`
      );
    } else {
      log('[OK] 실행해야 할 마이그레이션이 없습니다.');
    }
  } catch (migrationError) {
    log('[ERR] 기존 데이터베이스 마이그레이션 단계에서 예외가 발생했습니다.', migrationError);
    throw migrationError;
  }
}

/**
 * 대기 마이그레이션을 백업·자동 롤백·검증과 함께 실행하고 결과를 로그한다.
 * 실패가 하나라도 있으면 failureMessage 로 만든 에러를 던진다.
 */
export async function runPendingMigrationsOrThrow(
  db: Database.Database,
  migrations: Parameters<MigrationRunner['runMigrations']>[0],
  failureMessage: (failCount: number, detail: string, nextStep: string) => string
): Promise<void> {
  const runner = new MigrationRunner(db);
  const results = await runner.runMigrations(migrations, {
    createBackup: true,
    autoRollback: true,
    validate: true
  });

  const appliedCount = results.filter(r => r.success && !r.skipped).length;
  const skippedCount = results.filter(r => r.skipped).length;
  const failCount = results.filter(r => !r.success).length;

  log(`[OK] 마이그레이션 완료: 적용 ${appliedCount}개, 다른 프로세스가 적용해 건너뜀 ${skippedCount}개, 실패 ${failCount}개`);

  if (failCount > 0) {
    const failedMigrations = results.filter(r => !r.success);
    for (const failed of failedMigrations) {
      log(`   - ${failed.name} (v${failed.version}): ${failed.error}`);
    }
    const detail = failedMigrations
      .map(f => `${f.name} (v${f.version}): ${f.error ?? 'unknown error'}`)
      .join('; ');
    throw new Error(failureMessage(failCount, detail, nextStepAfterFailure(failedMigrations)));
  }
}

/** npm 설치 사용자도 할 수 있는 다음 행동. 저장소에만 있는 npm 스크립트는 가리키지 않는다 (#1903). */
function nextStepAfterFailure(failed: Awaited<ReturnType<MigrationRunner['runMigrations']>>): string {
  if (failed.some(f => f.backupFailed)) {
    return '마이그레이션 전 백업을 만들지 못해 아무 마이그레이션도 돌리지 않았습니다. DB 옆 backups 폴더의 디스크 공간과 쓰기 권한을 확인하고, 같은 DB 를 쓰는 다른 Memento 프로세스가 있으면 끝낸 뒤 서버를 다시 시작하세요.';
  }
  if (failed.some(f => f.lockTimeout)) {
    return '다른 프로세스가 같은 DB 의 쓰기 잠금을 오래 잡고 있어 기다리다 멈췄습니다(기본 60초). 같은 DB 를 쓰는 다른 Memento 프로세스가 끝난 뒤 서버를 다시 시작하세요.';
  }
  if (failed.some(f => f.rollbackSuccess === false)) {
    return '실패한 단계를 되돌리지 못했습니다. DB 옆 backups 폴더의 자동 백업으로 복구한 뒤 서버를 다시 시작하세요.';
  }
  return '실패한 단계는 되돌렸습니다. 같은 DB 를 쓰는 다른 Memento 프로세스(다른 MCP 클라이언트가 띄운 서버 포함)를 모두 끝낸 뒤 서버 하나만 다시 시작하세요. ' +
    '업그레이드 뒤 v48.0 이나 v49.0 오류가 되풀이되면 기록 복구 절차를 따르세요: https://github.com/jee1/memento/blob/main/docs/operations/ko/npx-troubleshooting.md . 그 밖의 오류가 되풀이되면 아래 안내대로 보고해 주세요.';
}
