/**
 * Migration: 071 — 버전 기록은 있는데 스키마가 없는 것 보정 (#1883)
 * Version: 71.0
 *
 * 뿌리는 하나다. schema.sql 이 마이그레이션에 뒤처졌다(010 의 `core_memory.version` 과 인덱스는 2026-08-22 에야
 * schema.sql 에 들어갔다). 그 schema.sql 로 만든 DB 가 두 경로로 "적용됨" 기록만 받았다.
 * - 기준선 기록: 1.23.0 ~ 1.30.0-c 의 새 DB 는 schema.sql 을 적용한 뒤 등록된 마이그레이션을 모두 적용됨으로 기록만 했다.
 * - 복구 스크립트: `scripts/restore-memory-db-from-corrupt.mjs` 는 셸 DB 에 있는 표와 컬럼만 복사하고 버전 기록은
 *   원본 행으로 덮었다. 운영 DB 는 2026-06-15 복구 때 그 schema.sql 로 만든 셸에 옮겨져 컬럼을 잃었다(#1886 에서 막음).
 * 보정 대상:
 * - 010 `core_memory.version` 과 `idx_core_memory_version`. 없으면 core 기억 저장이 실패한다.
 * - 009 `quality_metrics`, `quality_thresholds`, `quality_measurement_history` 와 인덱스 (1.23.0)
 * - 011 `meta_memory_stats` 와 인덱스, 트리거 (1.23.0)
 * - schema.sql 의 vec 표 가운데 없는 것(1.28.0 보다 앞선 버전의 `memory_item_vec_mock`, #564 의 벤치마크 제공자).
 *   만든 뒤 vec 트리거를 다시 맞춘다. 빠진 vec 표가 있는데 sqlite-vec 를 쓸 수 없으면 validateBefore 에서 실패한다.
 *   백업도 기록도 남기지 않고 다음 기동에서 다시 시도한다(새 DB 도 sqlite-vec 없이는 만들어지지 않는다).
 *
 * 042 사전 검사 방식은 이미 그 지점을 지난 DB(70 까지 올라간 DB)를 못 구하므로 새 마이그레이션으로 보정한다.
 * 정의는 지금 schema.sql 과 같다(새 DB 와 스키마가 같아지도록, tests/upgrade-from-releases.spec.ts 가 비교).
 * 이미 있는 것은 건드리지 않는다.
 */

import type Database from 'better-sqlite3';
import { logger } from '../../../../../shared/utils/logger.js';
import type { Migration } from '../types.js';
import {
  buildVecTableDdl,
  listExistingVecTables,
  recreateVecTriggers,
  repopulateVecTable,
  VEC_TABLES,
} from '../../vec-schema.js';

function tableExists(db: Database.Database, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

function columnExists(db: Database.Database, table: string, column: string): boolean {
  return (db.prepare('SELECT name FROM pragma_table_info(?)').all(table) as Array<{ name: string }>).some((c) => c.name === column);
}

function objectExists(db: Database.Database, type: 'index' | 'trigger', name: string): boolean {
  return Boolean(db.prepare('SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?').get(type, name));
}

interface Gap {
  /** 이 보정이 대신하는 마이그레이션과 고치는 것 */
  label: string;
  missing: (db: Database.Database) => boolean;
  ddl: string;
}

const GAPS: Gap[] = [
  {
    label: '010 core_memory.version',
    missing: (db) => tableExists(db, 'core_memory') && !columnExists(db, 'core_memory', 'version'),
    ddl: 'ALTER TABLE core_memory ADD COLUMN version INTEGER NOT NULL DEFAULT 1;',
  },
  {
    label: '010 idx_core_memory_version',
    missing: (db) => tableExists(db, 'core_memory') && !objectExists(db, 'index', 'idx_core_memory_version'),
    ddl: 'CREATE INDEX IF NOT EXISTS idx_core_memory_version ON core_memory(version);',
  },
  {
    label: '009 quality_metrics',
    missing: (db) => !tableExists(db, 'quality_metrics'),
    ddl: `CREATE TABLE IF NOT EXISTS quality_metrics (
  metric_namespace TEXT NOT NULL,
  metric_key TEXT NOT NULL,
  context TEXT NOT NULL DEFAULT 'default',
  metric_value REAL NOT NULL,
  measured_at TIMESTAMP NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pass', 'warning', 'fail')) DEFAULT 'pass',
  threshold_value REAL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (metric_namespace, metric_key, context)
);`,
  },
  {
    label: '009 idx_quality_metrics_namespace_key',
    missing: (db) => !objectExists(db, 'index', 'idx_quality_metrics_namespace_key'),
    ddl: 'CREATE INDEX IF NOT EXISTS idx_quality_metrics_namespace_key ON quality_metrics(metric_namespace, metric_key);',
  },
  {
    label: '009 idx_quality_metrics_context',
    missing: (db) => !objectExists(db, 'index', 'idx_quality_metrics_context'),
    ddl: 'CREATE INDEX IF NOT EXISTS idx_quality_metrics_context ON quality_metrics(context);',
  },
  {
    label: '009 idx_quality_metrics_status',
    missing: (db) => !objectExists(db, 'index', 'idx_quality_metrics_status'),
    ddl: 'CREATE INDEX IF NOT EXISTS idx_quality_metrics_status ON quality_metrics(status);',
  },
  {
    label: '009 idx_quality_metrics_measured_at',
    missing: (db) => !objectExists(db, 'index', 'idx_quality_metrics_measured_at'),
    ddl: 'CREATE INDEX IF NOT EXISTS idx_quality_metrics_measured_at ON quality_metrics(measured_at);',
  },
  {
    label: '009 quality_thresholds',
    missing: (db) => !tableExists(db, 'quality_thresholds'),
    ddl: `CREATE TABLE IF NOT EXISTS quality_thresholds (
  metric_namespace TEXT NOT NULL,
  metric_key TEXT NOT NULL,
  context TEXT NOT NULL DEFAULT 'default',
  threshold_value REAL NOT NULL,
  threshold_type TEXT NOT NULL CHECK (threshold_type IN ('min', 'max')),
  description TEXT,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (metric_namespace, metric_key, context)
);`,
  },
  {
    label: '009 idx_quality_thresholds_namespace_key',
    missing: (db) => !objectExists(db, 'index', 'idx_quality_thresholds_namespace_key'),
    ddl: 'CREATE INDEX IF NOT EXISTS idx_quality_thresholds_namespace_key ON quality_thresholds(metric_namespace, metric_key);',
  },
  {
    label: '009 idx_quality_thresholds_context',
    missing: (db) => !objectExists(db, 'index', 'idx_quality_thresholds_context'),
    ddl: 'CREATE INDEX IF NOT EXISTS idx_quality_thresholds_context ON quality_thresholds(context);',
  },
  {
    label: '009 quality_measurement_history',
    missing: (db) => !tableExists(db, 'quality_measurement_history'),
    ddl: `CREATE TABLE IF NOT EXISTS quality_measurement_history (
  id TEXT PRIMARY KEY,
  measurement_type TEXT NOT NULL CHECK (measurement_type IN ('batch', 'test', 'manual')),
  measured_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  metrics TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('success', 'warning', 'error')) DEFAULT 'success',
  warnings TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);`,
  },
  {
    label: '009 idx_quality_measurement_history_measured_at',
    missing: (db) => !objectExists(db, 'index', 'idx_quality_measurement_history_measured_at'),
    ddl: 'CREATE INDEX IF NOT EXISTS idx_quality_measurement_history_measured_at ON quality_measurement_history(measured_at);',
  },
  {
    label: '009 idx_quality_measurement_history_type',
    missing: (db) => !objectExists(db, 'index', 'idx_quality_measurement_history_type'),
    ddl: 'CREATE INDEX IF NOT EXISTS idx_quality_measurement_history_type ON quality_measurement_history(measurement_type);',
  },
  {
    label: '009 idx_quality_measurement_history_status',
    missing: (db) => !objectExists(db, 'index', 'idx_quality_measurement_history_status'),
    ddl: 'CREATE INDEX IF NOT EXISTS idx_quality_measurement_history_status ON quality_measurement_history(status);',
  },
  {
    label: '011 meta_memory_stats',
    missing: (db) => !tableExists(db, 'meta_memory_stats'),
    ddl: `CREATE TABLE IF NOT EXISTS meta_memory_stats (
  memory_id TEXT PRIMARY KEY,
  recall_count INTEGER DEFAULT 0 NOT NULL,
  success_count INTEGER DEFAULT 0 NOT NULL,
  failure_count INTEGER DEFAULT 0 NOT NULL,
  avg_confidence REAL DEFAULT 0.0 NOT NULL,
  last_recalled_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  FOREIGN KEY (memory_id) REFERENCES memory_item(id) ON DELETE CASCADE
);`,
  },
  {
    label: '011 idx_meta_memory_stats_recall_count',
    missing: (db) => !objectExists(db, 'index', 'idx_meta_memory_stats_recall_count'),
    ddl: 'CREATE INDEX IF NOT EXISTS idx_meta_memory_stats_recall_count ON meta_memory_stats(recall_count DESC);',
  },
  {
    label: '011 idx_meta_memory_stats_avg_confidence',
    missing: (db) => !objectExists(db, 'index', 'idx_meta_memory_stats_avg_confidence'),
    ddl: 'CREATE INDEX IF NOT EXISTS idx_meta_memory_stats_avg_confidence ON meta_memory_stats(avg_confidence DESC);',
  },
  {
    label: '011 idx_meta_memory_stats_last_recalled_at',
    missing: (db) => !objectExists(db, 'index', 'idx_meta_memory_stats_last_recalled_at'),
    ddl: 'CREATE INDEX IF NOT EXISTS idx_meta_memory_stats_last_recalled_at ON meta_memory_stats(last_recalled_at DESC);',
  },
  {
    label: '011 idx_meta_memory_stats_failure_count',
    missing: (db) => !objectExists(db, 'index', 'idx_meta_memory_stats_failure_count'),
    ddl: 'CREATE INDEX IF NOT EXISTS idx_meta_memory_stats_failure_count ON meta_memory_stats(failure_count DESC);',
  },
  {
    label: '011 trigger_meta_memory_stats_updated_at',
    missing: (db) => !objectExists(db, 'trigger', 'trigger_meta_memory_stats_updated_at'),
    ddl: `CREATE TRIGGER IF NOT EXISTS trigger_meta_memory_stats_updated_at
  AFTER UPDATE ON meta_memory_stats
  FOR EACH ROW
  WHEN NEW.updated_at = OLD.updated_at
BEGIN
  UPDATE meta_memory_stats
  SET updated_at = CURRENT_TIMESTAMP
  WHERE memory_id = NEW.memory_id;
END;`,
  },
];

function vecAvailable(db: Database.Database): boolean {
  try {
    db.prepare('SELECT vec_version()').get();
    return true;
  } catch {
    return false;
  }
}

function missingVecTables(db: Database.Database) {
  return VEC_TABLES.filter((table) => !tableExists(db, table.name));
}

function assertVecUsable(db: Database.Database): void {
  const vecTables = missingVecTables(db);
  if (vecTables.length > 0 && !vecAvailable(db)) {
    throw new Error(
      `071: sqlite-vec 를 불러오지 못해 빠진 vec 표를 만들 수 없다 (#1883): ${vecTables.map((t) => t.name).join(', ')}. ` +
        'sqlite-vec 를 쓸 수 있게 한 뒤 다시 기동하면 071 이 다시 돈다.',
    );
  }
}

export class BaselineGapRepairMigration implements Migration {
  version = '71.0';
  name = 'baseline-gap-repair';
  description = 'Create schema that the schema.sql baseline recorded but never created: core_memory.version, quality and meta_memory_stats tables (#1883)';

  // runner 는 validateBefore 를 백업 전에 부른다. 여기서 멈추면 기동마다 백업이 쌓이지 않는다.
  async validateBefore(db: Database.Database): Promise<void> {
    assertVecUsable(db);
  }

  async up(db: Database.Database): Promise<void> {
    assertVecUsable(db); // validate 를 끈 실행도 같은 조건으로 멈춘다
    const vecTables = missingVecTables(db);
    const repaired = GAPS.filter((gap) => gap.missing(db));
    for (const gap of repaired) db.exec(gap.ddl);
    for (const table of vecTables) {
      db.exec(buildVecTableDdl(table));
      repopulateVecTable(db, table);
    }
    if (vecTables.length > 0) recreateVecTriggers(db, listExistingVecTables(db));
    const labels = [...repaired.map((g) => g.label), ...vecTables.map((t) => `vec ${t.name}`)];
    if (labels.length > 0) {
      logger.warn(`071: schema.sql 기준선이 만들지 않은 스키마를 보정했다 (#1883): ${labels.join(', ')}`);
    }
  }

  async down(db: Database.Database): Promise<void> {
    if (tableExists(db, 'memento_schema_version')) {
      db.prepare('DELETE FROM memento_schema_version WHERE version = ?').run(this.version);
    }
  }

  async validateAfter(db: Database.Database): Promise<void> {
    const left = [...GAPS.filter((gap) => gap.missing(db)).map((g) => g.label), ...missingVecTables(db).map((t) => `vec ${t.name}`)];
    if (left.length > 0) throw new Error(`Migration 071 left baseline gaps: ${left.join(', ')}`);
  }
}

export default BaselineGapRepairMigration;
