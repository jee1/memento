import type Database from 'better-sqlite3';
import { dirname } from 'node:path';
import { DOCTOR_REPORT_HINT } from '../../../domains/telemetry/usage/usage-report.js';
import { backUpBesideDatabase } from './init-db-backup-copy.js';
import { log } from './init-log.js';
import { MigrationDetector } from './migration/migration-detector.js';
import { SchemaVersionManager } from './migration/schema-version-manager.js';

/** 이 판정으로 적은 기록의 checksum. 새 DB 기준선('bundled-schema-sql')과 구별한다. */
const OLD_SCHEMA_SQL_BASELINE_CHECKSUM = 'old-schema-sql-1.19.3-1.22.0';

interface ContainedMigration {
  version: string;
  /** 표 이름과 그 표에 있어야 할 칸 */
  columns: Record<string, string[]>;
  indexes?: string[];
  /** 표의 CREATE 문에 들어 있어야 할 글 */
  sqlIncludes?: Record<string, string>;
}

/**
 * 1.19.3~1.22.0 의 packages schema.sql 에 이미 든 마이그레이션과, 그것이 그 schema.sql 에 남긴 표, 칸, 색인 (#1881).
 * 그 판의 schema.sql 을 지금 마이그레이션과 하나씩 대조해 정했다. 든 번호는 연속 구간이 아니다(003, 009~011 은 없다).
 * 008 은 subject, predicate, object 와 그 색인만 들었다. triple_extracted 세 칸은 030 이 더하고 050 이 지워 새 DB 와 같아진다.
 * 각 마이그레이션의 validateAfter 는 008 의 그 세 칸을 요구해 이 판정에 쓰지 않는다.
 */
const CONTAINED_IN_OLD_SCHEMA_SQL: readonly ContainedMigration[] = [
  {
    version: '4.0',
    columns: { anchor: ['id', 'agent_id', 'slot', 'memory_id', 'created_at', 'updated_at'] },
    indexes: ['idx_anchor_agent_slot', 'idx_anchor_memory_id', 'idx_anchor_agent_memory'],
    sqlIncludes: { anchor: 'UNIQUE(agent_id, slot)' },
  },
  {
    version: '5.0',
    columns: {
      memory_relation: ['id', 'source_id', 'target_id', 'relation_type', 'confidence', 'created_at', 'updated_at', 'metadata'],
      relation_type_registry: ['type_name', 'category', 'description', 'applicable_types', 'default_confidence', 'search_boost', 'created_at'],
    },
    indexes: [
      'idx_memory_relation_source',
      'idx_memory_relation_target',
      'idx_memory_relation_type',
      'idx_memory_relation_confidence',
      'idx_memory_relation_source_type',
      'idx_memory_relation_target_type',
      'idx_relation_type_registry_category',
    ],
  },
  {
    version: '7.0',
    columns: { memory_item: ['workflow_name', 'skill_name', 'trigger_conditions'] },
    indexes: ['idx_memory_item_workflow_name', 'idx_memory_item_skill_name', 'idx_memory_link_source', 'idx_memory_link_target'],
    sqlIncludes: { memory_link: "'version_of'" },
  },
  {
    version: '8.0',
    columns: { memory_item: ['subject', 'predicate', 'object'] },
    indexes: ['idx_memory_item_triple'],
  },
  { version: '13.0', columns: { memory_item: ['version', 'version_series_id'] } },
  { version: '15.0', columns: { memory_item: ['owner_id'] }, indexes: ['idx_memory_item_owner_id'] },
  {
    version: '16.0',
    columns: { memory_item: ['process_id', 'session_id'] },
    indexes: ['idx_memory_item_process_id', 'idx_memory_item_session_id'],
  },
  {
    version: '17.0',
    columns: { memory_item: ['num_times', 'last_mentioned_at', 'source_session_id', 'confidence'] },
    indexes: ['idx_memory_item_last_mentioned_at', 'idx_memory_item_num_times'],
  },
  {
    version: '18.0',
    columns: {
      kg_triple: ['id', 'subject', 'predicate', 'object', 'owner_id', 'process_id', 'session_id', 'representative_memory_id', 'created_at'],
    },
    indexes: ['idx_kg_triple_spo', 'idx_kg_triple_representative', 'idx_kg_triple_owner', 'idx_kg_triple_process'],
    sqlIncludes: { kg_triple: 'UNIQUE(subject, predicate, object)' },
  },
  {
    version: '20.0',
    columns: { process_attribute: ['process_id', 'topics', 'workflow_names', 'skill_names', 'created_at', 'updated_at'] },
  },
];

/**
 * 1.19.3~1.22.0 의 packages 코드로 만든 DB 면 그 schema.sql 에 이미 든 마이그레이션의 버전 기록을 적고 true 를 돌려준다 (#1881).
 * 그 판은 새 DB 에 schema.sql 을 실행하고 기록은 '2.0' 한 줄만 남겨, 지금 코드가 004 부터 "이미 있음"으로 멈췄다.
 * 기록이 '2.0'(그 판의 schema.sql 기록)과 '3.0' 뿐이고, 든 마이그레이션의 표, 칸, 색인이 모두 있을 때만 적는다.
 * 하나라도 없으면 일부만 있는 DB 라 아무것도 적지 않는다(마이그레이션이 지금처럼 멈춘다). 자료는 건드리지 않고 기록 행만 더한다.
 * 적기 전에 DB 옆 backups 에 백업을 만들고, 백업이 실패하면 아무것도 적지 않고 오류를 던진다.
 * 든 것으로 확인되지 않은 마이그레이션(003, 006, 009~012, 014, 019, 021 이후)은 이어지는 마이그레이션 단계가 평소대로 돌린다.
 */
export async function recordOldSchemaSqlBaseline(db: Database.Database): Promise<boolean> {
  if (!isOldSchemaSqlDatabase(db)) return false;

  const versions = new Set(CONTAINED_IN_OLD_SCHEMA_SQL.map(c => c.version));
  const migrations = (await new MigrationDetector().detectAllMigrations())
    .map(d => d.migration)
    .filter(m => versions.has(m.version));
  if (migrations.length !== versions.size) {
    throw new Error(
      `[memento] 1.19.3~1.22.0 DB 기준선에 쓸 마이그레이션 ${versions.size}개 중 ${migrations.length}개만 찾았습니다. 빌드 산출물에 마이그레이션이 모두 들었는지 확인하세요.`
    );
  }

  // VACUUM INTO 는 트랜잭션 안에서 돌지 않아 백업은 잠금 밖에서 한다. 잠금 안에서 다시 판정해 그사이 다른 프로세스가 기록했으면 그대로 둔다.
  const backup = backUpBesideDatabase(db, 'old-schema-baseline');
  if (backup.error) throw backupFailedError(db.name, backup.path, backup.error);

  const versionManager = new SchemaVersionManager(db);
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!isOldSchemaSqlDatabase(db)) {
      db.exec('COMMIT');
      return false;
    }
    for (const migration of migrations) {
      await versionManager.recordVersion({
        version: migration.version,
        appliedAt: new Date(),
        migrationName: migration.name,
        checksum: OLD_SCHEMA_SQL_BASELINE_CHECKSUM,
        appliedBy: 'system',
        description: 'Baseline: already in the 1.19.3-1.22.0 schema.sql (#1881)',
      });
    }
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // COMMIT 이 실패해 트랜잭션이 이미 끝났으면 되돌릴 것이 없다
    }
    throw error;
  }
  log(`[OK] 1.19.3~1.22.0 schema.sql 로 만든 DB 입니다. 이미 든 마이그레이션 ${migrations.length}개를 기록했습니다. 백업: ${backup.path} (#1881)`);
  return true;
}

/** 기록이 그 판의 schema.sql 기록('2.0', initial-schema-v2, checksum 없음)과 '3.0' 뿐이고, 든 마이그레이션의 표, 칸, 색인이 모두 있다. */
function isOldSchemaSqlDatabase(db: Database.Database): boolean {
  return recordsAreOldSchemaSqlOnly(db) && missingContainedObjects(db).length === 0;
}

function recordsAreOldSchemaSqlOnly(db: Database.Database): boolean {
  if (!db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='memento_schema_version'`).get()) return false;
  const rows = db.prepare(`SELECT version, migration_name, checksum FROM memento_schema_version`).all() as Array<{
    version: string;
    migration_name: string;
    checksum: string | null;
  }>;
  const schemaSqlRecord = rows.some(r => r.version === '2.0' && r.migration_name === 'initial-schema-v2' && r.checksum === null);
  return schemaSqlRecord && rows.every(r => r.version === '2.0' || r.version === '3.0');
}

/** 든 마이그레이션이 schema.sql 에 남겼어야 할 것 중 없는 것의 이름 */
function missingContainedObjects(db: Database.Database): string[] {
  const missing: string[] = [];
  for (const contained of CONTAINED_IN_OLD_SCHEMA_SQL) {
    for (const [table, columns] of Object.entries(contained.columns)) {
      const present = new Set(db.prepare(`SELECT name FROM pragma_table_info(?)`).pluck().all(table) as string[]);
      for (const column of columns) if (!present.has(column)) missing.push(`${table}.${column}`);
    }
    for (const index of contained.indexes ?? []) {
      if (!db.prepare(`SELECT 1 FROM sqlite_master WHERE type='index' AND name=?`).get(index)) missing.push(index);
    }
    for (const [table, text] of Object.entries(contained.sqlIncludes ?? {})) {
      const sql = db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name=?`).pluck().get(table) as string | undefined;
      if (!sql?.includes(text)) missing.push(`${table}: ${text}`);
    }
  }
  return missing;
}

function backupFailedError(dbPath: string, backupPath: string, cause: unknown): Error {
  const message = cause instanceof Error ? cause.message : String(cause);
  return new Error(
    `[memento] 1.19.3~1.22.0 으로 만든 DB(${dbPath})의 마이그레이션 기록을 고치기 전에 백업(${backupPath})을 만들지 못해 아무것도 바꾸지 않았습니다(${message}). ` +
      `백업 폴더(${dirname(backupPath)})의 디스크 공간과 쓰기 권한을 확인한 뒤 서버를 다시 시작하세요. ${DOCTOR_REPORT_HINT}`,
    { cause }
  );
}
