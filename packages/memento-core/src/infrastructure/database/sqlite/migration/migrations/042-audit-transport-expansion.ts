import type Database from 'better-sqlite3';
import { logger } from '../../../../../shared/utils/logger.js';
import type { Migration } from '../types.js';
import { AuditHashChainMigration } from './040-audit-hash-chain.js';
import { rebuildAuditLogTransportCheck } from './audit-log-schema.js';

function auditTableSql(db: Database.Database): string {
  return (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'audit_log'").get() as {
    sql?: string;
  } | undefined)?.sql ?? '';
}

/** 버전 표에는 040 이 적용됨으로 적혔는데 audit_log 가 없는 그 불일치일 때만 true. */
function auditChainRecordedWithoutTable(db: Database.Database): boolean {
  if (auditTableSql(db)) return false;
  const versionTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memento_schema_version'").get();
  if (!versionTable) return false;
  return Boolean(db.prepare("SELECT 1 FROM memento_schema_version WHERE version = '40.0'").get());
}

export class AuditTransportExpansionMigration implements Migration {
  version = '42.0';
  name = 'audit-transport-expansion';
  description = 'Add WebSocket and REST tool transports to the audit vocabulary';

  async validateBefore(db: Database.Database): Promise<void> {
    if (!auditTableSql(db) && !auditChainRecordedWithoutTable(db)) throw new Error('audit_log table does not exist');
  }

  async up(db: Database.Database): Promise<void> {
    if (auditChainRecordedWithoutTable(db)) {
      // 1.29.0-c ~ 1.30.0-c 로 새로 만든 DB 는 schema.sql 기준선이 040 을 적용됨으로 적었지만 audit_log 가 없다 (#1876).
      logger.warn('042: memento_schema_version 에 040 이 있으나 audit_log 가 없어 040 의 DDL 로 만든다 (#1876)');
      await new AuditHashChainMigration().up(db);
    }
    const sql = auditTableSql(db);
    if (sql.includes("'mcp_ws'") && sql.includes("'rest'")) return;
    rebuildAuditLogTransportCheck(db);
  }

  async down(db: Database.Database): Promise<void> {
    const extendedRows = db.prepare(
      "SELECT COUNT(*) AS count FROM audit_log WHERE transport IN ('mcp_ws', 'rest')"
    ).get() as { count: number };
    if (extendedRows.count > 0) {
      throw new Error('Cannot remove audit transports while mcp_ws or rest records exist');
    }
    rebuildAuditLogTransportCheck(db, false);
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memento_schema_version'").get()) {
      db.prepare('DELETE FROM memento_schema_version WHERE version = ?').run(this.version);
    }
  }

  async validateAfter(db: Database.Database): Promise<void> {
    const sql = auditTableSql(db);
    if (!sql.includes("'mcp_ws'") || !sql.includes("'rest'")) {
      throw new Error('Migration 042 did not add mcp_ws and rest audit transports');
    }
  }
}

export default AuditTransportExpansionMigration;
