import type Database from 'better-sqlite3';
import { populateVecTables } from './init-legacy-schema.js';
import { DOCTOR_REPORT_HINT } from '../../../domains/telemetry/usage/usage-report.js';
import { log } from './init-log.js';
import { applySchemaWithMigrationBaseline } from './init-migration-baseline.js';
import { MigrationDetector } from './migration/migration-detector.js';
import { runPendingMigrationsOrThrow } from './init-migrate-existing.js';

export async function bootstrapNewDatabaseSchema(db: Database.Database): Promise<void> {
  log('[INFO] 새 데이터베이스 감지 - 초기화 전략 결정 중...');

  db.exec(`
        CREATE TABLE IF NOT EXISTS memento_schema_version (
          version TEXT PRIMARY KEY,
          applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          migration_name TEXT NOT NULL,
          checksum TEXT,
          applied_by TEXT DEFAULT 'system',
          description TEXT
        )
      `);

  let hasPendingMigrations: boolean;
  try {
    const detector = new MigrationDetector();
    const detectionResult = await detector.detectPendingMigrations(db);
    const memoryItemReady = Boolean(
      db
        .prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_item' LIMIT 1`)
        .get()
    );
    const pendingCount = detectionResult.pendingMigrations.length;
    hasPendingMigrations = pendingCount > 0 && memoryItemReady;
    if (pendingCount > 0 && !memoryItemReady) {
      log(
        '[INFO] 기본 테이블(memory_item) 없음 — 대기 중인 증분 마이그레이션은 건너뛰고 schema.sql로 초기화합니다'
      );
    }

    if (hasPendingMigrations) {
      log(`[PKG] 마이그레이션 발견: ${detectionResult.pendingMigrations.length}개 - 마이그레이션 우선 실행`);

      await runPendingMigrationsOrThrow(
        db,
        detectionResult.pendingMigrations.map(d => d.migration),
        (failCount, detail) =>
          `신규 DB 마이그레이션 실패 (${failCount}건). schema.sql 폴백 없이 중단합니다. ${detail} ${DOCTOR_REPORT_HINT}`
      );

      populateVecTables(db, []);

      try {
        const zeroVersionCount = db.prepare(`
            SELECT COUNT(*) as count FROM core_memory WHERE version = 0
          `).get() as { count: number } | undefined;

        if (zeroVersionCount && zeroVersionCount.count > 0) {
          const errorMessage = `마이그레이션 검증 실패: core_memory 테이블에 version=0인 행이 ${zeroVersionCount.count}개 있습니다. 마이그레이션 010이 완료되지 않았을 수 있습니다.`;
          log(`[ERR] ${errorMessage}`);
          throw new Error(errorMessage);
        }

        log('[OK] core_memory 버전 마이그레이션 검증 완료 (version=0인 행 없음)');
      } catch (validationError) {
        if (validationError instanceof Error && validationError.message.includes('no such table')) {
          log('[WARN]  core_memory 테이블이 없습니다. 마이그레이션 002가 아직 실행되지 않았을 수 있습니다.');
        } else {
          throw validationError;
        }
      }
    }
  } catch (migrationError) {
    log('[ERR] 신규 DB: 마이그레이션 감지/실행 중 오류 발생:', migrationError);
    throw migrationError;
  }

  if (!hasPendingMigrations) {
    log('[INFO] schema.sql 실행 (최신 스키마 적용)');
    await applySchemaWithMigrationBaseline(db);
  }
}

/**
 * 표만 있고 기록이 없는 빈 DB 를 새 DB 로 다시 만들기 전에 객체를 모두 지운다(#1986, 호출 init-half-initialized.ts). 쓰기 잠금 안에서 부른다.
 * 트리거를 먼저 지운다. 지운 표를 가리키는 트리거가 남으면 다음 DROP 이 no such table 로 실패한다.
 * 가상 표를 부속 표보다 먼저 지워 부속 표가 함께 지워지게 한다. 인덱스는 표와 함께 지워진다.
 */
export function dropAllSchemaObjects(db: Database.Database): void {
  for (const { type, name } of db
    .prepare(`SELECT type, name FROM sqlite_master WHERE type IN ('trigger', 'view') ORDER BY type = 'view'`)
    .all() as Array<{ type: string; name: string }>) {
    db.exec(`DROP ${type.toUpperCase()} IF EXISTS "${name.replaceAll('"', '""')}"`);
  }
  for (const name of db
    .prepare(`SELECT name FROM pragma_table_list WHERE schema = 'main' AND type IN ('table', 'virtual', 'shadow') AND name NOT LIKE 'sqlite_%' ORDER BY type <> 'virtual'`)
    .pluck()
    .all() as string[]) {
    db.exec(`DROP TABLE IF EXISTS "${name.replaceAll('"', '""')}"`);
  }
}
