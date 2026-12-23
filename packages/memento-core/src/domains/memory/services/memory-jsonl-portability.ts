/**
 * JSONL memory export/import (Issue #668).
 */

import { createHash } from 'crypto';
import type Database from 'better-sqlite3';
import { DatabaseUtils } from '../../../shared/utils/database.js';
import { backfillSoftDeletedRows, normalizeMemoryItemTimestamps } from '../../../shared/utils/memory-item-row-invariants.js';
import { rewriteLegacyNfdMemoryRows } from '../../../shared/utils/legacy-nfd-rewrite.js';

const MEMORY_JSONL_FORMAT_VERSION = 1;

/**
 * 저장 표마다 이 형식에서의 처지 (#1869). 새 표를 더하면 여기에 분류해야 시험이 통과한다
 * (memory-jsonl-portability.spec.ts). 손으로 고른 목록이 마이그레이션을 놓치지 않게 한다.
 *
 * - exported: 이 형식이 담는다.
 * - excluded_user_data: 사용자 데이터지만 v1 은 담지 않는다. export 와 import 결과에 표 이름과 행 수만 적는다.
 *   전체 복원은 `npm run db:backup` 파일 백업으로 한다. 옮기는 형식은 #1871.
 * - not_user_data: 다시 만드는 표, 운영 기록, 시드 설정, 쓰는 코드가 없는 표.
 */
export const MEMORY_JSONL_TABLE_CLASS = {
  memory_item: 'exported',
  memory_relation: 'exported',
  core_memory: 'excluded_user_data',
  knowledge_vault: 'excluded_user_data',
  feedback_event: 'excluded_user_data',
  anchor: 'excluded_user_data',
  memory_link: 'excluded_user_data',
  memory_tag: 'excluded_user_data',
  memory_item_tag: 'excluded_user_data',
  memory_provenance: 'excluded_user_data',
  memory_review_candidate: 'excluded_user_data',
  memory_supersede_candidate: 'excluded_user_data',
  memory_supersede_event: 'excluded_user_data',
  memory_content_history: 'excluded_user_data',
  procedural_execution_evidence: 'excluded_user_data',
  setting_override: 'excluded_user_data',
  setting_override_event: 'excluded_user_data',
  agent_session: 'excluded_user_data',
  agent_observation: 'excluded_user_data',
  agent_memory_promotion_candidate: 'excluded_user_data',
  process_attribute: 'excluded_user_data',
  // 첨부 복사본의 행(#1937). 파일이 보관 폴더에 있어 행만 옮기면 없는 파일을 가리킨다
  memory_attachment: 'excluded_user_data',
  // 이 DB 의 복사본 하위 폴더를 정하는 무작위 값(#1937). 다른 DB 로 옮기면 두 DB 를 가르지 못한다
  attachment_store_id: 'not_user_data',
  memory_embedding: 'not_user_data',
  // 받아쓰기 할 일과 같은 소리 표지, 그 소리 sha256(#1937). 사본 파일이 없는 곳에서는 쓸모가 없고, 받아쓴 글과 상태는 memory_item 에 있다
  attachment_transcription_job: 'not_user_data',
  attachment_transcription_audio: 'not_user_data',
  attachment_description_job: 'not_user_data',
  memory_supersede_judge_failure: 'not_user_data',
  cluster_judge_score: 'not_user_data',
  consolidation_label_free_vector: 'not_user_data',
  embedding_model_registry: 'not_user_data',
  meta_memory_stats: 'not_user_data',
  relation_type_registry: 'not_user_data',
  wm_buffer: 'not_user_data',
  memento_schema_version: 'not_user_data',
  fts5_migration_status: 'not_user_data',
  quality_metrics: 'not_user_data',
  quality_thresholds: 'not_user_data',
  quality_measurement_history: 'not_user_data',
  telemetry_events: 'not_user_data',
  telemetry_daily_metrics: 'not_user_data',
  memory_review_queue_health_snapshot: 'not_user_data',
  memory_forgetting_event: 'not_user_data',
  audit_log: 'not_user_data',
  job_run: 'not_user_data',
  job_run_log: 'not_user_data',
  llm_usage_attempt: 'not_user_data',
  llm_usage_logical: 'not_user_data',
  ranking_weight_proposal: 'not_user_data',
  rejection_gate_baseline: 'not_user_data',
  usage_daily_count: 'not_user_data',
} as const satisfies Record<string, 'exported' | 'excluded_user_data' | 'not_user_data'>;

const EXCLUDED_USER_DATA_TABLES = Object.entries(MEMORY_JSONL_TABLE_CLASS)
  .filter(([, cls]) => cls === 'excluded_user_data')
  .map(([table]) => table);

type MemoryJsonlRecordType = 'memory_item' | 'memory_relation';

export interface MemoryJsonlManifest {
  type: 'manifest';
  format_version: number;
  schema_version: string;
  exported_at: string;
  include_relations: boolean;
  record_counts: {
    memory_item: number;
    memory_relation: number;
  };
  checksum: string;
  /** 담지 않은 사용자 데이터 표의 export 시점 행 수. 이 필드가 없는 옛 export 도 받는다. */
  excluded_user_data?: Record<string, number>;
}

export interface MemoryJsonlRecord {
  type: MemoryJsonlRecordType;
  row: Record<string, unknown>;
}

export interface MemoryExportOptions {
  includeRelations?: boolean;
}

export interface MemoryImportOptions {
  /**
   * When true, accept an export whose schema version is older than the target DB.
   * Only the version check is skipped: data migrations applied since that version do not touch the imported rows.
   * An export newer than the target DB is always refused, because its extra columns would be dropped.
   */
  allowLegacySchema?: boolean;
}

export interface MemoryImportResult {
  memoryItems: number;
  memoryRelations: number;
  schemaVersion: string;
  /** 원본에 있었지만 이 형식이 옮기지 않은 표와 행 수. 옛 export 는 이 정보가 없어 null. */
  excludedUserData: Record<string, number> | null;
  /** 옛 export 에서 마이그레이션이 지운 컬럼이라 버린 것(`표.컬럼`). 없으면 빈 배열. */
  droppedColumns: string[];
  /** 가져온 행에 047, 068 의 행 불변식을 맞추며 고친 수(시각 값, 삭제 시각 채움, 삭제 행 핀 풂) (#1872). */
  correctedRows: { timestamps: number; softDeleted: number; unpinned: number; nfc: number };
}

export class MemoryJsonlSchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MemoryJsonlSchemaError';
  }
}

export class MemoryJsonlChecksumError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MemoryJsonlChecksumError';
  }
}

function tableColumns(db: Database.Database, table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return rows.map(r => r.name);
}

function countExcludedUserData(db: Database.Database): Record<string, number> {
  const existing = new Set(
    (DatabaseUtils.all(db, `SELECT name FROM sqlite_master WHERE type = 'table'`) as Array<{ name: string }>).map(
      (r) => r.name,
    ),
  );
  const counts: Record<string, number> = {};
  for (const table of EXCLUDED_USER_DATA_TABLES) {
    if (!existing.has(table)) continue;
    const row = DatabaseUtils.get(db, `SELECT COUNT(*) AS n FROM ${table}`) as { n: number };
    counts[table] = row.n;
  }
  return counts;
}

/**
 * 가져온 행이 이미 있으면 그 행을 고친다. `INSERT OR REPLACE` 는 행을 지웠다 다시 넣어
 * ON DELETE CASCADE 로 그 기억의 링크, 태그, 피드백, 임베딩을 함께 지웠다 (#1872).
 */
const IMPORT_CONFLICT_COLUMNS = {
  memory_item: ['id'],
  memory_relation: ['source_id', 'target_id', 'relation_type'],
} as const satisfies Record<MemoryJsonlRecordType, readonly string[]>;

function buildUpsertStatement(table: MemoryJsonlRecordType, columns: string[]): string {
  const placeholders = columns.map(() => '?').join(', ');
  const conflict: readonly string[] = IMPORT_CONFLICT_COLUMNS[table];
  const updates = columns.filter((c) => !conflict.includes(c)).map((c) => `${c} = excluded.${c}`);
  const onConflict = updates.length > 0 ? `DO UPDATE SET ${updates.join(', ')}` : 'DO NOTHING';
  return `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders}) ON CONFLICT(${conflict.join(', ')}) ${onConflict}`;
}

/**
 * 번호 마이그레이션이 지운 export 표 컬럼. 옛 export 를 `--allow-legacy` 로 넣을 때만 이 컬럼을 버리고 결과에 알린다.
 * 목록에 없는 모르는 컬럼은 계속 거부한다. 새 마이그레이션이 이 표들의 컬럼을 지우면
 * memory-jsonl-portability.spec.ts 가 이 목록에 넣으라고 실패한다.
 */
export const COLUMNS_DROPPED_BY_MIGRATIONS: Record<MemoryJsonlRecordType, Record<string, string>> = {
  memory_item: {
    triple_extracted: '050',
    triple_extracted_status: '050',
    triple_extraction_metadata: '050',
    subject: '050',
    predicate: '050',
    object: '050',
    consolidation_score: '051',
    g_value: '051',
  },
  memory_relation: {},
};

const SCHEMA_VERSION_PATTERN = /^\d+(\.\d+)?$/;

/**
 * 이 DB 에 적용된 가장 높은 번호 마이그레이션. export 가 적고 import 가 대상 DB 와 맞춰 본다 (#1869).
 * 손으로 적은 "최신 버전" 상수는 마이그레이션이 늘 때 따라가지 못해 037 뒤 모든 export 를 거부했다.
 * 마지막에 적용된 번호가 아니라 최고 번호를 본다. 옛 번호를 다시 적용한 DB 를 낮은 버전으로 보지 않게 한다.
 */
function recordedSchemaVersion(db: Database.Database, role: 'source' | 'target'): string {
  let row: { version: string | null } | undefined;
  try {
    row = DatabaseUtils.get(
      db,
      'SELECT version FROM memento_schema_version ORDER BY CAST(version AS REAL) DESC LIMIT 1',
    ) as { version: string | null } | undefined;
  } catch {
    row = undefined;
  }
  const version = row?.version;
  if (typeof version !== 'string' || !SCHEMA_VERSION_PATTERN.test(version)) {
    throw new MemoryJsonlSchemaError(
      `The ${role} database has no recorded schema version; open it with initializeDatabase first`,
    );
  }
  return version;
}

function buildMemoryJsonlContent(
  db: Database.Database,
  options: MemoryExportOptions,
  schemaVersion: string,
): string {
  const includeRelations = options.includeRelations ?? false;

  const memoryColumns = tableColumns(db, 'memory_item');
  const memoryRows = DatabaseUtils.all(
    db,
    `SELECT ${memoryColumns.join(', ')} FROM memory_item ORDER BY id ASC`,
  ) as Record<string, unknown>[];

  const records: MemoryJsonlRecord[] = memoryRows.map(row => ({
    type: 'memory_item',
    row,
  }));

  let relationCount = 0;
  if (includeRelations) {
    const relationColumns = tableColumns(db, 'memory_relation');
    const relationRows = DatabaseUtils.all(
      db,
      `SELECT ${relationColumns.join(', ')} FROM memory_relation ORDER BY id ASC`,
    ) as Record<string, unknown>[];
    relationCount = relationRows.length;
    for (const row of relationRows) {
      records.push({ type: 'memory_relation', row });
    }
  }

  const recordLines = records.map(r => JSON.stringify(r));
  const checksum = createHash('sha256').update(recordLines.join('\n')).digest('hex');

  const manifest: MemoryJsonlManifest = {
    type: 'manifest',
    format_version: MEMORY_JSONL_FORMAT_VERSION,
    schema_version: schemaVersion,
    exported_at: new Date().toISOString(),
    include_relations: includeRelations,
    record_counts: {
      memory_item: memoryRows.length,
      memory_relation: relationCount,
    },
    checksum,
    excluded_user_data: countExcludedUserData(db),
  };

  return [JSON.stringify(manifest), ...recordLines].join('\n') + (records.length > 0 ? '\n' : '');
}

export async function exportMemoryJsonl(
  db: Database.Database,
  options: MemoryExportOptions = {},
): Promise<string> {
  // 행, 관계, 제외 표 행 수를 한 시점에서 읽는다. 서버가 쓰는 중이어도 manifest 와 행이 어긋나지 않게 한다.
  return db.transaction(() => buildMemoryJsonlContent(db, options, recordedSchemaVersion(db, 'source')))();
}

function parseMemoryJsonl(content: string): {
  manifest: MemoryJsonlManifest;
  records: MemoryJsonlRecord[];
} {
  const lines = content.split(/\r?\n/).filter(line => line.trim().length > 0);
  if (lines.length === 0) {
    throw new Error('JSONL file is empty');
  }

  const manifest = JSON.parse(lines[0]!) as MemoryJsonlManifest;
  if (manifest.type !== 'manifest') {
    throw new Error('First line must be a manifest record');
  }

  const records = lines.slice(1).map((line, index) => {
    try {
      return JSON.parse(line) as MemoryJsonlRecord;
    } catch {
      throw new Error(`Invalid JSON on line ${index + 2}`);
    }
  });

  return { manifest, records };
}

/** @returns 대상보다 옛 export 를 `--allow-legacy` 로 받는 경우 true */
function validateSchemaVersion(
  exported: string,
  target: string,
  options: MemoryImportOptions,
): boolean {
  if (typeof exported !== 'string' || !SCHEMA_VERSION_PATTERN.test(exported)) {
    throw new MemoryJsonlSchemaError(`Unsupported schema_version ${String(exported)}`);
  }
  const exportedNumber = Number(exported);
  const targetNumber = Number(target);
  if (exportedNumber > targetNumber) {
    throw new MemoryJsonlSchemaError(
      `schema_version ${exported} is newer than the target database (${target}); the export came from a newer Memento, upgrade Memento before importing`,
    );
  }
  if (exportedNumber < targetNumber && !options.allowLegacySchema) {
    throw new MemoryJsonlSchemaError(
      `schema_version ${exported} is older than the target database (${target}); pass --allow-legacy to import it`,
    );
  }
  return exportedNumber < targetNumber;
}

function validateManifest(
  manifest: MemoryJsonlManifest,
  records: MemoryJsonlRecord[],
  targetSchemaVersion: string,
  options: MemoryImportOptions,
): boolean {
  if (manifest.format_version !== MEMORY_JSONL_FORMAT_VERSION) {
    throw new MemoryJsonlSchemaError(
      `Unsupported format_version ${manifest.format_version}; expected ${MEMORY_JSONL_FORMAT_VERSION}`,
    );
  }

  const legacy = validateSchemaVersion(manifest.schema_version, targetSchemaVersion, options);

  const recordLines = records.map(r => JSON.stringify(r));
  const checksum = createHash('sha256').update(recordLines.join('\n')).digest('hex');
  if (checksum !== manifest.checksum) {
    throw new MemoryJsonlChecksumError('Checksum mismatch — file may be corrupted or tampered');
  }

  const memoryCount = records.filter(r => r.type === 'memory_item').length;
  const relationCount = records.filter(r => r.type === 'memory_relation').length;
  if (memoryCount !== manifest.record_counts.memory_item) {
    throw new MemoryJsonlChecksumError(
      `memory_item count mismatch: manifest=${manifest.record_counts.memory_item}, actual=${memoryCount}`,
    );
  }
  if (relationCount !== manifest.record_counts.memory_relation) {
    throw new MemoryJsonlChecksumError(
      `memory_relation count mismatch: manifest=${manifest.record_counts.memory_relation}, actual=${relationCount}`,
    );
  }
  return legacy;
}

/** 표마다 허용 컬럼과 준비된 upsert 문장을 한 번만 만들어 행마다 다시 컴파일하지 않는다. */
function createRowWriter(
  db: Database.Database,
  table: MemoryJsonlRecordType,
  omitColumns: string[] = [],
): (row: Record<string, unknown>) => void {
  const allowed = new Set(tableColumns(db, table));
  const statements = new Map<string, Database.Statement>();
  return (row) => {
    const columns = Object.keys(row).filter((key) => allowed.has(key) && !omitColumns.includes(key));
    if (columns.length === 0) return;
    const key = columns.join(',');
    let statement = statements.get(key);
    if (!statement) {
      statement = db.prepare(buildUpsertStatement(table, columns));
      statements.set(key, statement);
    }
    statement.run(...columns.map((col) => row[col]));
  };
}

/**
 * 버전이 같아도 중간 마이그레이션이 빠진 DB 는 컬럼이 다르다. 행 쓰기는 대상에 없는 컬럼을 버리므로,
 * export 의 컬럼이 대상 표에 모두 있는지 먼저 확인한다 (#1869). 오류에는 컬럼 이름만 적는다.
 * 옛 export 는 마이그레이션이 지운 것으로 알려진 컬럼만 버리고, 버린 이름(`표.컬럼`)을 돌려준다.
 */
function checkTargetColumns(
  db: Database.Database,
  table: MemoryJsonlRecordType,
  rows: MemoryJsonlRecord[],
  legacyExportVersion: number | null,
): string[] {
  const allowed = new Set(tableColumns(db, table));
  const missing = new Set<string>();
  for (const { row } of rows) {
    for (const column of Object.keys(row)) {
      if (!allowed.has(column)) missing.add(column);
    }
  }
  const dropped: Record<string, string> = COLUMNS_DROPPED_BY_MIGRATIONS[table];
  // 그 컬럼을 지운 마이그레이션보다 옛 export 일 때만 버린다. 지운 뒤 손으로 되살린 컬럼은 거부한다.
  const droppable = (c: string) =>
    legacyExportVersion !== null && c in dropped && legacyExportVersion < Number(dropped[c]);
  const unknown = [...missing].filter((c) => !droppable(c)).sort();
  if (unknown.length > 0) {
    throw new MemoryJsonlSchemaError(
      `The target ${table} table lacks columns present in the export: ${unknown.join(', ')}. ` +
        'Import into a database of the same Memento version, or use a db:backup file to move the whole database',
    );
  }
  return [...missing].sort().map((c) => `${table}.${c}`);
}

/**
 * 옛 export 는 지금 표의 컬럼을 다 갖지 않는다. 이미 있는 기억 위에 넣으면 export 에 없는 컬럼
 * (deleted_at, superseded_by 등)은 대상 값이 남아 두 시점이 섞인 행이 된다. 그래서 옛 export 는
 * 그 기억이 아직 없는 DB 에만 넣는다. 오류에는 건수만 적는다.
 */
function assertNoExistingMemories(db: Database.Database, rows: MemoryJsonlRecord[]): void {
  const exists = db.prepare('SELECT 1 FROM memory_item WHERE id = ?');
  const existing = rows.filter(({ row }) => exists.get(row['id']) !== undefined).length;
  if (existing > 0) {
    throw new MemoryJsonlSchemaError(
      `--allow-legacy imports only into a database that does not hold these memories yet: ${existing} of ${rows.length} already exist. Import into a new, empty database`,
    );
  }
}

/** manifest 의 excluded_user_data 는 체크섬 밖이라 알려진 표와 음이 아닌 정수만 결과로 넘긴다. */
function readExcludedUserData(manifest: MemoryJsonlManifest): Record<string, number> | null {
  const value: unknown = manifest.excluded_user_data;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const known = new Set(EXCLUDED_USER_DATA_TABLES);
  const counts: Record<string, number> = {};
  for (const [table, count] of Object.entries(value as Record<string, unknown>)) {
    if (!known.has(table) || !Number.isInteger(count) || (count as number) < 0) return null;
    counts[table] = count as number;
  }
  return counts;
}

export function importMemoryJsonl(
  db: Database.Database,
  content: string,
  options: MemoryImportOptions = {},
): MemoryImportResult {
  const { manifest, records } = parseMemoryJsonl(content);
  const legacy = validateManifest(manifest, records, recordedSchemaVersion(db, 'target'), options);

  const memoryRecords = records.filter(r => r.type === 'memory_item');
  const relationRecords = records.filter(r => r.type === 'memory_relation');
  const legacyExportVersion = legacy ? Number(manifest.schema_version) : null;
  const droppedColumns = [
    ...checkTargetColumns(db, 'memory_item', memoryRecords, legacyExportVersion),
    ...checkTargetColumns(db, 'memory_relation', relationRecords, legacyExportVersion),
  ];

  if (legacy) assertNoExistingMemories(db, memoryRecords);

  const writeMemory = createRowWriter(db, 'memory_item');
  const writeRelation = createRowWriter(db, 'memory_relation', ['id']);
  const importedIds = memoryRecords.map(({ row }) => String(row['id']));
  let correctedRows: MemoryImportResult['correctedRows'] = { timestamps: 0, softDeleted: 0, unpinned: 0, nfc: 0 };
  const importTx = db.transaction(() => {
    for (const record of memoryRecords) writeMemory(record.row);
    for (const record of relationRecords) writeRelation(record.row);
    // 번호 마이그레이션을 거치지 않은 행에 데이터 마이그레이션 047, 068, 080 의 불변식을 맞춘다 (#1872, #2028).
    // 048, 049 는 050 이 지운 triple 컬럼에 기대어 지금 스키마에서 다시 돌릴 수 없다.
    const timestamps = normalizeMemoryItemTimestamps(db, importedIds);
    const softDeleted = backfillSoftDeletedRows(db, importedIds);
    const nfc = rewriteLegacyNfdMemoryRows(db, importedIds, { countPairs: false });
    correctedRows = {
      timestamps: timestamps.createdAt + timestamps.lastAccessedAt,
      softDeleted: softDeleted.deletedAt,
      unpinned: softDeleted.unpinned,
      nfc: nfc.rows,
    };
  });

  importTx();

  return {
    memoryItems: memoryRecords.length,
    memoryRelations: relationRecords.length,
    schemaVersion: manifest.schema_version,
    excludedUserData: readExcludedUserData(manifest),
    droppedColumns,
    correctedRows,
  };
}
