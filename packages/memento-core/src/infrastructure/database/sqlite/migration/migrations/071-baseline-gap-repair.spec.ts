import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { logger } from '../../../../../shared/utils/logger.js';
import { diffSchemas, readSchemaShape } from '../../../../../../../../scripts/lib/schema-diff.js';
import { closeDatabase, initializeDatabase } from '../../init.js';
import { BaselineGapRepairMigration } from './071-baseline-gap-repair.js';

function schema(db: Database.Database): unknown[] {
  return db.prepare(`SELECT type, name, sql FROM sqlite_master ORDER BY type, name`).all();
}

describe('071 baseline gap repair (#1883)', () => {
  let dir: string;
  let db: Database.Database;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'memento-071-'));
    db = await initializeDatabase(join(dir, 'fresh.db'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true });
  });

  it('changes nothing and logs nothing on a DB that already has everything', async () => {
    const before = schema(db);
    const warn = vi.spyOn(logger, 'warn');

    await new BaselineGapRepairMigration().up(db);

    expect(schema(db)).toEqual(before);
    expect(warn.mock.calls.filter(([m]) => String(m).includes('#1883'))).toHaveLength(0);
  });

  it('fails, so 71.0 is not recorded, when vec tables are missing and sqlite-vec is not loaded', async () => {
    const plain = new Database(':memory:');
    try {
      await expect(new BaselineGapRepairMigration().validateBefore(plain)).rejects.toThrow(/sqlite-vec .*memory_item_vec_mock/);
      await expect(new BaselineGapRepairMigration().up(plain)).rejects.toThrow(/sqlite-vec .*memory_item_vec_mock/);
      expect(plain.prepare(`SELECT count(*) AS n FROM sqlite_master`).get()).toEqual({ n: 0 });
    } finally {
      plain.close();
    }
  });

  it('recreates an index or trigger that is missing while its table exists', async () => {
    const reference = readSchemaShape(db);
    db.exec('DROP TRIGGER trigger_meta_memory_stats_updated_at; DROP INDEX idx_quality_metrics_status;');

    await new BaselineGapRepairMigration().up(db);

    expect(diffSchemas(reference, readSchemaShape(db))).toEqual([]);
  });

  it('recreates what the baseline skipped, the same as a fresh DB, and logs one line', async () => {
    const reference = readSchemaShape(db);
    db.exec(`DROP INDEX idx_core_memory_version; ALTER TABLE core_memory DROP COLUMN version;
             DROP TABLE meta_memory_stats; DROP TABLE quality_metrics; DROP TABLE quality_thresholds; DROP TABLE quality_measurement_history;`);
    db.prepare(`INSERT INTO core_memory (core_id, key, value) VALUES ('c-existing', 'k', 'v')`).run();
    const warn = vi.spyOn(logger, 'warn');
    const migration = new BaselineGapRepairMigration();

    await migration.up(db);
    await migration.validateAfter(db);

    expect(diffSchemas(reference, readSchemaShape(db))).toEqual([]);
    expect(db.prepare(`SELECT version FROM core_memory WHERE core_id = 'c-existing'`).get()).toEqual({ version: 1 });
    expect(warn.mock.calls.filter(([m]) => String(m).includes('#1883'))).toHaveLength(1);
  });
});
