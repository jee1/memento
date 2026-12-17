/* eslint-disable no-console */
/* eslint-disable security/detect-non-literal-fs-filename */
/**
 * #1881 — 저장소 코드 1.19.3~1.22.0 으로 만든 DB 에, 그 판의 schema.sql 에 이미 든 마이그레이션의 버전 기록을 적는다.
 *
 *   npm run db:record-old-schema-baseline -- <db 경로>            확인만 한다(아무것도 쓰지 않는다)
 *   npm run db:record-old-schema-baseline -- <db 경로> --apply    맞으면 백업 뒤 기록을 적는다
 *
 * 그 판은 새 DB 에 schema.sql 을 실행하고 버전 기록은 '2.0' 한 줄만 남겼다. 지금 코드는 schema.sql 에 이미 든 표를 다시 만들려다
 * 마이그레이션 004 에서 "anchor table already exists" 로 멈춘다. npm 판과 Docker 판은 새 DB 에 표를 만들지 못해 이 상태가 되지 않는다.
 *
 * - 기록이 그 판의 schema.sql 기록('2.0', initial-schema-v2, checksum 없음)과 '3.0' 뿐이고, 아래 열 개 마이그레이션이 그 schema.sql 에
 *   남긴 표, 칸, 색인이 모두 있을 때만 적는다. 하나라도 어긋나면 이유를 내고 아무것도 쓰지 않는다(exit 1).
 * - 적는 것은 버전 기록 행뿐이다(checksum 'old-schema-sql-1.19.3-1.22.0'). 자료는 건드리지 않는다. 나머지 마이그레이션은
 *   그 뒤 서버를 기동하면 평소대로 돈다.
 * - --apply 는 먼저 DB 를 읽기 전용으로 열어 판정한다. 해당 없으면 쓰기로 열지 않고 끝낸다(파일을 바꾸지 않는다).
 *   해당하면 쓰기로 열어 배타 잠금을 잡는다. 서버 등 다른 프로세스가 DB 를 열고 있으면 쓰지 않고 멈춘다(exit 3).
 *   잠근 뒤 다시 판정하고, DB 옆 backups/memory-backup-old-schema-baseline-<시각>-<임의 8자>.db 로 백업한 뒤(원본 DB 의 권한보다
 *   넓지 않게), 쓰기 트랜잭션 안에서 한 번 더 판정해 적는다.
 *   되돌리려면 서버를 끄고 그 백업을 DB 자리에 되돌린다.
 * - exit 0: 적었다(확인만이면 적을 수 있다). 1: 해당 없음. 2: 사용법 오류. 3: DB 를 쓰는 다른 프로세스가 있거나 백업 실패.
 *   4: 그 밖의 오류(DB 가 아닌 파일, 읽기 전용 DB 등). 기록은 한 트랜잭션이라 적다 실패하면 하나도 남지 않는다.
 */
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBackupFile, ensureBackupDir, PIIMasker } from '@memento/core';

export const OLD_SCHEMA_SQL_BASELINE_CHECKSUM = 'old-schema-sql-1.19.3-1.22.0';

interface ContainedMigration {
  version: string;
  name: string;
  /** 표 이름과 그 표에 있어야 할 칸 */
  columns: Record<string, string[]>;
  indexes?: string[];
  /** 표의 CREATE 문에 들어 있어야 할 글 */
  sqlIncludes?: Record<string, string>;
}

/**
 * 1.19.3~1.22.0 의 packages schema.sql(그 기간 태그 모두 같은 파일)에 이미 든 마이그레이션과, 그것이 남긴 표, 칸, 색인.
 * 그 schema.sql 로 만든 DB 사본에 지금 마이그레이션을 하나씩 돌려 대조해 정했다. 연속 구간이 아니다(003, 009~011 은 없다).
 * 008 은 subject, predicate, object 와 그 색인만 들었다. triple_extracted 세 칸은 030 이 더하고 050 이 지워 새 DB 와 같아진다.
 * 이름은 지금 마이그레이션 모듈의 name 과 같아야 한다(시험이 고정).
 */
export const CONTAINED_IN_OLD_SCHEMA_SQL: readonly ContainedMigration[] = [
  {
    version: '4.0',
    name: 'anchor-table',
    columns: { anchor: ['id', 'agent_id', 'slot', 'memory_id', 'created_at', 'updated_at'] },
    indexes: ['idx_anchor_agent_slot', 'idx_anchor_memory_id', 'idx_anchor_agent_memory'],
    sqlIncludes: { anchor: 'UNIQUE(agent_id, slot)' },
  },
  {
    version: '5.0',
    name: 'relation-engine-schema',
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
    name: 'procedural-memory-enhancement',
    columns: { memory_item: ['workflow_name', 'skill_name', 'trigger_conditions'] },
    indexes: ['idx_memory_item_workflow_name', 'idx_memory_item_skill_name', 'idx_memory_link_source', 'idx_memory_link_target'],
    sqlIncludes: { memory_link: "'version_of'" },
  },
  {
    version: '8.0',
    name: 'arigraph-schema-expansion',
    columns: { memory_item: ['subject', 'predicate', 'object'] },
    indexes: ['idx_memory_item_triple'],
  },
  { version: '13.0', name: 'procedural-version-fields', columns: { memory_item: ['version', 'version_series_id'] } },
  { version: '15.0', name: 'memory-item-owner-id', columns: { memory_item: ['owner_id'] }, indexes: ['idx_memory_item_owner_id'] },
  {
    version: '16.0',
    name: 'memory-item-attribution',
    columns: { memory_item: ['process_id', 'session_id'] },
    indexes: ['idx_memory_item_process_id', 'idx_memory_item_session_id'],
  },
  {
    version: '17.0',
    name: 'fact-metadata-fields',
    columns: { memory_item: ['num_times', 'last_mentioned_at', 'source_session_id', 'confidence'] },
    indexes: ['idx_memory_item_last_mentioned_at', 'idx_memory_item_num_times'],
  },
  {
    version: '18.0',
    name: 'kg-triple-table',
    columns: {
      kg_triple: ['id', 'subject', 'predicate', 'object', 'owner_id', 'process_id', 'session_id', 'representative_memory_id', 'created_at'],
    },
    indexes: ['idx_kg_triple_spo', 'idx_kg_triple_representative', 'idx_kg_triple_owner', 'idx_kg_triple_process'],
    sqlIncludes: { kg_triple: 'UNIQUE(subject, predicate, object)' },
  },
  {
    version: '20.0',
    name: 'process-attribute-table',
    columns: { process_attribute: ['process_id', 'topics', 'workflow_names', 'skill_names', 'created_at', 'updated_at'] },
  },
];

export type RecordOutcome =
  | { status: 'recorded'; versions: string[]; backupPath: string }
  | { status: 'applicable'; versions: string[] }
  | { status: 'not-applicable'; reasons: string[] }
  | { status: 'in-use'; reason: string }
  | { status: 'backup-failed'; backupPath: string; reason: string }
  | { status: 'write-failed'; backupPath: string; reason: string };

/** 이 DB 가 그 판의 schema.sql 로 만든 DB 가 아닌 이유. 빈 목록이면 기록을 적을 수 있다. */
function reasonsNotOldSchemaSql(db: Database.Database): string[] {
  if (!db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='memento_schema_version'`).get()) {
    return ['버전 기록 표(memento_schema_version)가 없습니다'];
  }
  const rows = db.prepare(`SELECT version, migration_name, checksum FROM memento_schema_version`).all() as Array<{
    version: string;
    migration_name: string;
    checksum: string | null;
  }>;
  const reasons: string[] = [];
  if (!rows.some((r) => r.version === '2.0' && r.migration_name === 'initial-schema-v2' && r.checksum === null)) {
    reasons.push("1.19.3~1.22.0 의 schema.sql 기록('2.0', initial-schema-v2, checksum 없음)이 없습니다");
  }
  const others = rows.map((r) => r.version).filter((v) => v !== '2.0' && v !== '3.0');
  if (others.length > 0) reasons.push(`그 판 뒤의 기록이 있습니다: ${others.slice(0, 5).join(', ')}${others.length > 5 ? ' 외' : ''}`);
  if (reasons.length > 0) return reasons;

  const missing = missingContainedObjects(db);
  if (missing.length > 0) reasons.push(`표, 칸, 색인이 일부만 있습니다. 없는 것: ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ` 외 ${missing.length - 5}개` : ''}`);
  return reasons;
}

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
      if (!sql?.includes(text)) missing.push(`${table} 의 ${text}`);
    }
  }
  return missing;
}

export function recordOldSchemaBaseline(dbPath: string, options: { apply: boolean }): RecordOutcome {
  const versions = CONTAINED_IN_OLD_SCHEMA_SQL.map((c) => c.version);
  // --apply 여도 먼저 읽기 전용으로 판정한다. 쓰기로 열면 빈 파일에 머리글이 생기고 남은 -wal 이 본 파일로 옮겨져,
  // 해당 없는 DB 의 바이트가 바뀐다. 해당할 때만 쓰기로 연다.
  const readonly = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const reasons = reasonsNotOldSchemaSql(readonly);
    if (reasons.length > 0) return { status: 'not-applicable', reasons };
    if (!options.apply) return { status: 'applicable', versions };
  } finally {
    readonly.close();
  }

  const db = new Database(dbPath, { fileMustExist: true });
  try {
    db.pragma('busy_timeout = 3000');
    // 배타 잠금을 잡아 닫을 때까지 쥔다. 서버가 WAL 로 열어 둔 DB 면 여기서 SQLITE_BUSY 가 나 아무것도 쓰지 않는다.
    db.pragma('locking_mode = EXCLUSIVE');
    try {
      db.exec('BEGIN EXCLUSIVE');
      db.exec('COMMIT');
    } catch (error) {
      if ((error as { code?: string }).code?.startsWith('SQLITE_BUSY')) {
        return { status: 'in-use', reason: '다른 프로세스(Memento 서버 등)가 이 DB 를 열고 있습니다. 모두 끈 뒤 다시 실행하세요.' };
      }
      throw error;
    }

    // 읽기 전용 판정과 잠금 사이에 바뀌었을 수 있어 잠금 안에서 다시 본다
    const reasons = reasonsNotOldSchemaSql(db);
    if (reasons.length > 0) return { status: 'not-applicable', reasons };

    // 심볼릭 링크면 실제 DB 옆(-wal, -shm 과 같은 폴더)에 둔다
    const dbDir = dirname(realpathSync(dbPath));
    const backupPath = join(
      dbDir,
      'backups',
      `memory-backup-old-schema-baseline-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}.db`,
    );
    let created = false;
    try {
      // 새 backups 폴더는 DB 폴더의, 백업 파일은 원본 DB 의 권한보다 넓지 않게 만든다(VACUUM INTO 는 미리 만든 빈 파일에 쓴다).
      // 원본이 읽기 전용이어도 쓸 수 있게 주인 읽기, 쓰기는 늘 둔다.
      ensureBackupDir(dirname(backupPath), dbDir);
      createBackupFile(backupPath, dbPath);
      created = true;
      // 배타 잠금 안이라 백업과 아래 기록 사이에 다른 프로세스가 쓰지 못한다.
      db.prepare('VACUUM INTO ?').run(backupPath);
    } catch (error) {
      // 덜 쓴 파일이 정식 백업 이름으로 남지 않게 지운다
      if (created) {
        try {
          rmSync(backupPath, { force: true });
        } catch {
          // 지우지 못해도 백업 실패로 알린다
        }
      }
      return { status: 'backup-failed', backupPath, reason: error instanceof Error ? error.message : String(error) };
    }

    db.exec('BEGIN IMMEDIATE');
    try {
      const again = reasonsNotOldSchemaSql(db);
      if (again.length > 0) {
        db.exec('ROLLBACK');
        return { status: 'not-applicable', reasons: again };
      }
      const insert = db.prepare(
        `INSERT INTO memento_schema_version (version, migration_name, checksum, applied_by, description) VALUES (?, ?, ?, 'system', ?)`,
      );
      for (const contained of CONTAINED_IN_OLD_SCHEMA_SQL) {
        insert.run(contained.version, contained.name, OLD_SCHEMA_SQL_BASELINE_CHECKSUM, 'Baseline: already in the 1.19.3-1.22.0 schema.sql (#1881)');
      }
      db.exec('COMMIT');
    } catch (error) {
      if (db.inTransaction) db.exec('ROLLBACK');
      return { status: 'write-failed', backupPath, reason: error instanceof Error ? error.message : String(error) };
    }
    return { status: 'recorded', versions, backupPath };
  } finally {
    db.close();
  }
}

function main(argv: string[]): number {
  const args = argv.filter((a) => a !== '--apply');
  const apply = argv.includes('--apply');
  const target = args[0];
  if (!target || args.length > 1 || target === '--help' || target === '-h') {
    console.log('사용법: npm run db:record-old-schema-baseline -- <db 경로> [--apply]   (#1881, 기본은 확인만)');
    return target === '--help' || target === '-h' ? 0 : 2;
  }
  if (!existsSync(target)) {
    console.error(`DB 파일이 없습니다: ${target}`);
    return 2;
  }
  let outcome: RecordOutcome;
  try {
    outcome = recordOldSchemaBaseline(target, { apply });
  } catch (error) {
    console.error(`아무것도 쓰지 않았습니다. DB 를 열거나 읽지 못했습니다: ${PIIMasker.mask(error instanceof Error ? error.message : String(error)).masked}`);
    return 4;
  }
  switch (outcome.status) {
    case 'applicable':
      console.log(`1.19.3~1.22.0 schema.sql 로 만든 DB 입니다. --apply 로 실행하면 기록 ${outcome.versions.join(', ')} 을 적습니다.`);
      return 0;
    case 'recorded':
      console.log(`기록 ${outcome.versions.join(', ')} 을 적었습니다. 백업: ${outcome.backupPath}`);
      console.log('이제 서버를 기동하면 나머지 마이그레이션이 돕니다. 되돌리려면 서버를 끄고 위 백업을 DB 자리에 되돌리세요.');
      return 0;
    case 'not-applicable':
      console.log('이 DB 는 해당하지 않아 아무것도 쓰지 않았습니다.');
      for (const reason of outcome.reasons) console.log(`- ${reason}`);
      return 1;
    case 'in-use':
      console.error(`아무것도 쓰지 않았습니다. ${outcome.reason}`);
      return 3;
    case 'backup-failed':
      console.error(`백업(${outcome.backupPath})을 만들지 못해 아무것도 쓰지 않았습니다: ${outcome.reason}`);
      return 3;
    case 'write-failed':
      console.error(`기록을 적지 못해 되돌렸습니다(DB 는 그대로입니다): ${outcome.reason}. 이번에 만든 백업: ${outcome.backupPath}`);
      return 4;
  }
}

// 심볼릭 링크를 거친 경로로 실행해도 main 이 돌도록 실제 경로로 비교한다
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
