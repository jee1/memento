import type Database from 'better-sqlite3';
import { applySchema } from './apply-schema.js';
import { MigrationDetector } from './migration/migration-detector.js';
import { SchemaVersionManager } from './migration/schema-version-manager.js';

const BASELINE_FROM_SCHEMA_SQL_CHECKSUM = 'bundled-schema-sql';

/**
 * 신규 DB에 schema.sql 을 적용하고, 증분 마이그레이션 목록과 memento_schema_version 을 맞춘다.
 * 기록이 없으면 다음 기동 시 pending 마이그레이션이 중복 실행된다.
 * 표와 기록을 한 쓰기 트랜잭션으로 묶는다. 같은 빈 DB 를 함께 초기화하는 다른 프로세스가 표만 있고 기록이 없는 DB 를
 * 보면 기존 DB 로 여겨 002 부터 다시 돌리다 duplicate column 으로 죽는다 (#1976). 도중에 실패하면 schema.sql 표와 기준선이 남지 않는다.
 * 잠금을 기다리는 동안 다른 프로세스가 먼저 초기화를 마쳤으면 아무것도 하지 않는다.
 */
export async function applySchemaWithMigrationBaseline(db: Database.Database): Promise<void> {
  const detector = new MigrationDetector();
  const all = await detector.detectAllMigrations();
  if (all.length === 0) {
    throw new Error(
      '[memento] 마이그레이션 모듈을 로드할 수 없습니다. 빌드 산출물에 migration 스크립트가 포함됐는지 확인하세요.'
    );
  }
  const versionManager = new SchemaVersionManager(db);
  db.exec('BEGIN IMMEDIATE');
  try {
    if (db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_item'`).get()) {
      db.exec('COMMIT');
      return;
    }
    applySchema(db);
    for (const { migration } of all) {
      await versionManager.recordVersion({
        version: migration.version,
        appliedAt: new Date(),
        migrationName: migration.name,
        checksum: BASELINE_FROM_SCHEMA_SQL_CHECKSUM,
        appliedBy: 'system',
        description: migration.description
          ? `${migration.description} (baseline: schema.sql)`
          : 'Baseline: full schema applied via bundled schema.sql (fresh DB)',
      });
    }
    db.exec('COMMIT');
  } catch (e) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback failure
    }
    throw e;
  }
}
