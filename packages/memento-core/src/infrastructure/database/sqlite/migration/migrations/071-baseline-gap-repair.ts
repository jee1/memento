/**
 * Migration: 071 — schema.sql 기준선이 적용됨으로 적었지만 만들지 않은 스키마 보정 (#1883)
 * Version: 71.0
 *
 * 1.23.0 ~ 1.30.0-c 의 새 DB 는 schema.sql 을 적용한 뒤 등록된 마이그레이션을 모두 적용됨으로 기록만 했다.
 * 그런데 그때 schema.sql 에는 아래가 없었다. 그래서 그 버전으로 만든 DB 는 지금까지 올려도 없다.
 * - 010 `core_memory.version` 과 `idx_core_memory_version` (1.23.0 ~ 1.30.0-c). 없으면 core 기억 저장이 실패한다.
 * - 009 `quality_metrics`, `quality_thresholds`, `quality_measurement_history` 와 인덱스 (1.23.0)
 * - 011 `meta_memory_stats` 와 인덱스, 트리거 (1.23.0)
 *
 * 042 사전 검사 방식은 이미 그 지점을 지난 DB(70 까지 올라간 DB)를 못 구하므로 새 마이그레이션으로 보정한다.
 * 정의는 지금 schema.sql 과 같다(새 DB 와 스키마가 같아지도록, tests/upgrade-from-releases.spec.ts 가 비교).
 * 이미 있는 것은 건드리지 않는다.
 */

import type Database from 'better-sqlite3';
import { logger } from '../../../../../shared/utils/logger.js';
import type { Migration } from '../types.js';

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
);
CREATE INDEX IF NOT EXISTS idx_quality_metrics_namespace_key ON quality_metrics(metric_namespace, metric_key);
CREATE INDEX IF NOT EXISTS idx_quality_metrics_context ON quality_metrics(context);
CREATE INDEX IF NOT EXISTS idx_quality_metrics_status ON quality_metrics(status);
CREATE INDEX IF NOT EXISTS idx_quality_metrics_measured_at ON quality_metrics(measured_at);`,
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
);
CREATE INDEX IF NOT EXISTS idx_quality_thresholds_namespace_key ON quality_thresholds(metric_namespace, metric_key);
CREATE INDEX IF NOT EXISTS idx_quality_thresholds_context ON quality_thresholds(context);`,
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
);
CREATE INDEX IF NOT EXISTS idx_quality_measurement_history_measured_at ON quality_measurement_history(measured_at);
CREATE INDEX IF NOT EXISTS idx_quality_measurement_history_type ON quality_measurement_history(measurement_type);
CREATE INDEX IF NOT EXISTS idx_quality_measurement_history_status ON quality_measurement_history(status);`,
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
);
CREATE INDEX IF NOT EXISTS idx_meta_memory_stats_recall_count ON meta_memory_stats(recall_count DESC);
CREATE INDEX IF NOT EXISTS idx_meta_memory_stats_avg_confidence ON meta_memory_stats(avg_confidence DESC);
CREATE INDEX IF NOT EXISTS idx_meta_memory_stats_last_recalled_at ON meta_memory_stats(last_recalled_at DESC);
CREATE INDEX IF NOT EXISTS idx_meta_memory_stats_failure_count ON meta_memory_stats(failure_count DESC);
CREATE TRIGGER IF NOT EXISTS trigger_meta_memory_stats_updated_at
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

export class BaselineGapRepairMigration implements Migration {
  version = '71.0';
  name = 'baseline-gap-repair';
  description = 'Create schema that the schema.sql baseline recorded but never created: core_memory.version, quality and meta_memory_stats tables (#1883)';

  async validateBefore(_db: Database.Database): Promise<void> {}

  async up(db: Database.Database): Promise<void> {
    const repaired = GAPS.filter((gap) => gap.missing(db));
    for (const gap of repaired) db.exec(gap.ddl);
    if (repaired.length > 0) {
      logger.warn(`071: schema.sql 기준선이 만들지 않은 스키마를 보정했다 (#1883): ${repaired.map((g) => g.label).join(', ')}`);
    }
  }

  async down(db: Database.Database): Promise<void> {
    if (tableExists(db, 'memento_schema_version')) {
      db.prepare('DELETE FROM memento_schema_version WHERE version = ?').run(this.version);
    }
  }

  async validateAfter(db: Database.Database): Promise<void> {
    const left = GAPS.filter((gap) => gap.missing(db)).map((g) => g.label);
    if (left.length > 0) throw new Error(`Migration 071 left baseline gaps: ${left.join(', ')}`);
  }
}

export default BaselineGapRepairMigration;
