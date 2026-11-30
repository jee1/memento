import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { logger } from '../../../../../shared/utils/logger.js';
import { MigrationDetector } from '../migration-detector.js';
import { AuditHashChainMigration } from './040-audit-hash-chain.js';
import { AuditTransportExpansionMigration } from './042-audit-transport-expansion.js';

const SCHEMA_VERSION_TABLE = `CREATE TABLE memento_schema_version (
  version TEXT PRIMARY KEY, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, migration_name TEXT NOT NULL,
  checksum TEXT, applied_by TEXT DEFAULT 'system', description TEXT)`;

function auditObjects(db: Database.Database): unknown[] {
  return db
    .prepare(`SELECT type, name, sql FROM sqlite_master WHERE tbl_name = 'audit_log' ORDER BY type, name`)
    .all();
}

describe('042 when the schema.sql baseline recorded 040 without audit_log (#1876)', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    db.exec('CREATE TABLE memory_item (id TEXT PRIMARY KEY)');
    db.exec(SCHEMA_VERSION_TABLE);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
  });

  async function referenceAuditObjects(): Promise<unknown[]> {
    const reference = new Database(':memory:');
    try {
      reference.exec('CREATE TABLE memory_item (id TEXT PRIMARY KEY)');
      await new AuditHashChainMigration().up(reference);
      await new AuditTransportExpansionMigration().up(reference);
      return auditObjects(reference);
    } finally {
      reference.close();
    }
  }

  it('creates audit_log with 040 DDL, logs one line, and ends like a DB where 040 really ran', async () => {
    db.prepare(`INSERT INTO memento_schema_version (version, migration_name, checksum) VALUES ('40.0', 'audit-hash-chain', 'bundled-schema-sql')`).run();
    const warn = vi.spyOn(logger, 'warn');
    const migration = new AuditTransportExpansionMigration();

    await migration.validateBefore(db);
    await migration.up(db);
    await migration.validateAfter(db);

    expect(warn.mock.calls.filter(([message]) => String(message).includes('#1876'))).toHaveLength(1);
    expect(auditObjects(db)).toEqual(await referenceAuditObjects());
  });

  it('still stops when 040 really ran (not a baseline record) and audit_log was dropped later', async () => {
    db.prepare(`INSERT INTO memento_schema_version (version, migration_name, checksum) VALUES ('40.0', 'audit-hash-chain', 'real-run-checksum')`).run();
    await expect(new AuditTransportExpansionMigration().validateBefore(db)).rejects.toThrow('audit_log table does not exist');
  });

  it('down() returns quietly when a failed repair was rolled back and audit_log is gone again', async () => {
    await expect(new AuditTransportExpansionMigration().down(db)).resolves.toBeUndefined();
  });

  it('still stops when audit_log is missing and 040 is not recorded', async () => {
    await expect(new AuditTransportExpansionMigration().validateBefore(db)).rejects.toThrow('audit_log table does not exist');
  });

  it('takes the normal path, with the same resulting DDL, when audit_log already exists', async () => {
    db.prepare(`INSERT INTO memento_schema_version (version, migration_name, checksum) VALUES ('40.0', 'audit-hash-chain', 'bundled-schema-sql')`).run();
    await new AuditHashChainMigration().up(db);
    const warn = vi.spyOn(logger, 'warn');

    await new AuditTransportExpansionMigration().up(db);

    expect(warn.mock.calls.filter(([message]) => String(message).includes('#1876'))).toHaveLength(0);
    expect(auditObjects(db)).toEqual(await referenceAuditObjects());
  });
});

describe('audit transport expansion migration', () => {
  let db: Database.Database;

  beforeEach(async () => {
    db = new Database(':memory:');
    db.exec('CREATE TABLE memory_item (id TEXT PRIMARY KEY)');
    await new AuditHashChainMigration().up(db);
    db.prepare(`
      INSERT INTO audit_log (
        id, transport, tool_or_endpoint, action, result_status, evidence_mode,
        request_seen, response_seen, tool_args_state, output_state, audit_verdict, current_hash
      ) VALUES ('existing', 'mcp_http', 'recall', 'read', 'success', 'metadata_only', 1, 1, 'omitted', 'omitted', 'pass', 'existing-hash')
    `).run();
  });

  afterEach(() => db.close());

  it('preserves existing rows while adding mcp_ws and rest to the validated vocabulary', async () => {
    const migrations = await new MigrationDetector().detectAllMigrations();
    const detected = migrations.find(({ migration }) => migration.version === '42.0');
    expect(detected, 'migration 42.0 must be discoverable').toBeDefined();
    if (!detected) return;

    await detected.migration.up(db);
    await expect(detected.migration.validateAfter(db)).resolves.toBeUndefined();

    expect(db.prepare('SELECT id, transport FROM audit_log').all()).toEqual([
      { id: 'existing', transport: 'mcp_http' },
    ]);
    for (const transport of ['mcp_ws', 'rest']) {
      expect(() => db.prepare(`
        INSERT INTO audit_log (
          id, transport, tool_or_endpoint, action, result_status, evidence_mode,
          request_seen, response_seen, tool_args_state, output_state, audit_verdict, current_hash
        ) VALUES (?, ?, 'remember', 'write', 'success', 'metadata_only', 1, 1, 'omitted', 'omitted', 'pass', ?)
      `).run(`entry-${transport}`, transport, `hash-${transport}`)).not.toThrow();
    }

    expect(() => db.prepare("UPDATE audit_log SET result_status = 'failure' WHERE id = 'existing'").run())
      .toThrow('audit_log is append-only');
    expect(() => db.prepare("DELETE FROM audit_log WHERE id = 'existing'").run())
      .toThrow('audit_log is append-only');
  });
});
