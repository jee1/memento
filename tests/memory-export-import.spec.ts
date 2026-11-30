/**
 * JSONL memory export/import round-trip (#668, #1869)
 *
 * 실제 경로만 쓴다: initializeDatabase 로 만든 원본과 대상, exportMemoryJsonl, importMemoryJsonl.
 * 옛 시험은 손으로 적은 버전 상수를 적는 sync export 를 써서, 037 뒤 모든 export 가 거부되는 것을 못 잡았다.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  closeDatabase,
  exportMemoryJsonl,
  importMemoryJsonl,
  initializeDatabase,
  MemoryJsonlSchemaError,
  readCurrentSchemaVersion,
} from '@memento/core';
import { MigrationDetector } from '../packages/memento-core/src/infrastructure/database/sqlite/migration/migration-detector.js';
import { createTestMemory, setupTestDatabase, cleanupTestDatabase } from '../packages/memento-core/test/helpers/test-database.js';
import { DatabaseUtils } from '../packages/memento-core/src/shared/utils/database.js';

function withManifestVersion(jsonl: string, version: string): string {
  const [first, ...rest] = jsonl.split('\n');
  const manifest = JSON.parse(first!);
  manifest.schema_version = version;
  return [JSON.stringify(manifest), ...rest].join('\n');
}

/** memory_item 이나 memory_relation 을 FK 로 참조하는 모든 표의 행 수. */
function dependentRowCounts(db: Database.Database): Record<string, number> {
  const tables = (DatabaseUtils.all(db, `SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%'`) as Array<{ name: string }>)
    .map((t) => t.name)
    .filter((name) =>
      (DatabaseUtils.all(db, `SELECT "table" AS parent FROM pragma_foreign_key_list(?)`, [name]) as Array<{ parent: string }>).some(
        (fk) => fk.parent === 'memory_item' || fk.parent === 'memory_relation',
      ),
    );
  return Object.fromEntries(
    tables.map((t) => [t, (DatabaseUtils.get(db, `SELECT COUNT(*) AS n FROM "${t}"`) as { n: number }).n]),
  );
}

function allMemoryRows(db: Database.Database): unknown[] {
  return DatabaseUtils.all(db, 'SELECT * FROM memory_item ORDER BY id');
}

describe('memory export/import JSONL round-trip', () => {
  let dir: string;
  let source: Database.Database;
  let target: Database.Database;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'memento-jsonl-'));
    source = await initializeDatabase(join(dir, 'source.db'));
    target = await initializeDatabase(join(dir, 'target.db'));
  });

  afterEach(() => {
    closeDatabase(source);
    closeDatabase(target);
    rmSync(dir, { recursive: true, force: true });
  });

  it('restores every memory_item column and relations from a current export into a fresh DB', async () => {
    const a = createTestMemory(source, { content: 'Round trip memory A', type: 'semantic', tags: ['export', 'test'] });
    const b = createTestMemory(source, { content: 'Round trip memory B', type: 'episodic', importance: 0.8 });
    DatabaseUtils.run(
      source,
      `INSERT INTO memory_relation (source_id, target_id, relation_type, confidence) VALUES (?, ?, 'REFERENCES', 0.85)`,
      [a, b],
    );

    const jsonl = await exportMemoryJsonl(source, { includeRelations: true });
    const result = importMemoryJsonl(target, jsonl);

    expect(result).toMatchObject({ memoryItems: 2, memoryRelations: 1 });
    expect(allMemoryRows(target)).toEqual(allMemoryRows(source));
    expect(
      DatabaseUtils.get(target, 'SELECT relation_type FROM memory_relation WHERE source_id = ? AND target_id = ?', [a, b]),
    ).toEqual({ relation_type: 'REFERENCES' });
  });

  it('writes the version of the newest registered migration, so a new migration cannot break the round trip', async () => {
    const newest = (await new MigrationDetector().detectAllMigrations())
      .map(({ migration }) => Number(migration.version))
      .reduce((max, v) => Math.max(max, v), 0);

    const manifest = JSON.parse((await exportMemoryJsonl(source)).split('\n')[0]!);

    expect(Number(manifest.schema_version)).toBe(newest);
    expect(Number(readCurrentSchemaVersion(target))).toBe(newest);
  });

  it('reports user data the format does not carry, as table names and row counts only', async () => {
    DatabaseUtils.run(source, `INSERT INTO core_memory (core_id, key, value) VALUES ('c1', 'k', 'secret value')`);

    const jsonl = await exportMemoryJsonl(source);
    const manifest = JSON.parse(jsonl.split('\n')[0]!);
    const result = importMemoryJsonl(target, jsonl);

    expect(manifest.excluded_user_data.core_memory).toBe(1);
    expect(manifest.excluded_user_data.knowledge_vault).toBe(0);
    expect(result.excludedUserData).toEqual(manifest.excluded_user_data);
    expect(jsonl).not.toContain('secret value');
  });

  it('refuses an export newer than the target DB even with allowLegacySchema', async () => {
    createTestMemory(source, { content: 'from the future', type: 'semantic' });
    const newer = String(Number(readCurrentSchemaVersion(target)) + 1);
    const jsonl = withManifestVersion(await exportMemoryJsonl(source), `${newer}.0`);

    expect(() => importMemoryJsonl(target, jsonl)).toThrow(MemoryJsonlSchemaError);
    expect(() => importMemoryJsonl(target, jsonl, { allowLegacySchema: true })).toThrow(/newer than the target/);
    expect(allMemoryRows(target)).toEqual([]);
  });

  it('imports an older export only with allowLegacySchema', async () => {
    createTestMemory(source, { content: 'from an older install', type: 'semantic' });
    const jsonl = withManifestVersion(await exportMemoryJsonl(source), '37.0');

    expect(() => importMemoryJsonl(target, jsonl)).toThrow(/older than the target/);
    expect(importMemoryJsonl(target, jsonl, { allowLegacySchema: true }).memoryItems).toBe(1);
  });

  it('refuses an export whose columns the target table lacks, even at the same version', async () => {
    createTestMemory(source, { content: 'has a column the target lacks', type: 'semantic' });
    source.exec('ALTER TABLE memory_item ADD COLUMN extra_note TEXT');
    const jsonl = await exportMemoryJsonl(source);

    expect(() => importMemoryJsonl(target, jsonl, { allowLegacySchema: true })).toThrow(/lacks columns present in the export: extra_note/);
    expect(allMemoryRows(target)).toEqual([]);
  });

  it('rejects a malformed schema_version instead of treating it as old', async () => {
    const jsonl = await exportMemoryJsonl(source);
    for (const bad of ['', '0x45', '6.9e1']) {
      expect(() => importMemoryJsonl(target, withManifestVersion(jsonl, bad), { allowLegacySchema: true })).toThrow(
        /Unsupported schema_version/,
      );
    }
  });

  it('uses the highest applied migration, not the last applied one', async () => {
    const highest = readCurrentSchemaVersion(target);
    DatabaseUtils.run(target, `UPDATE memento_schema_version SET applied_at = '2999-01-01T00:00:00.000Z' WHERE version = '2.0'`);
    expect(readCurrentSchemaVersion(target)).toBe('2.0');

    const jsonl = withManifestVersion(await exportMemoryJsonl(source), highest!);

    expect(() => importMemoryJsonl(target, jsonl)).not.toThrow();
  });

  it('ignores a tampered excluded_user_data block in the import result', async () => {
    const [first, ...rest] = (await exportMemoryJsonl(source)).split('\n');
    const manifest = JSON.parse(first!);
    manifest.excluded_user_data = { core_memory: 'lots' };
    const result = importMemoryJsonl(target, [JSON.stringify(manifest), ...rest].join('\n'));

    expect(result.excludedUserData).toBeNull();
  });

  it('keeps every FK-dependent row of the target when the same export is imported twice (#1872)', async () => {
    const a = createTestMemory(source, { content: 'linked A', type: 'semantic' });
    const b = createTestMemory(source, { content: 'linked B', type: 'semantic' });
    DatabaseUtils.run(source, `INSERT INTO memory_relation (source_id, target_id, relation_type) VALUES (?, ?, 'REFERENCES')`, [a, b]);
    const jsonl = await exportMemoryJsonl(source, { includeRelations: true });
    importMemoryJsonl(target, jsonl);
    DatabaseUtils.run(target, `INSERT INTO memory_link (source_id, target_id, relation_type) VALUES (?, ?, 'derived_from')`, [a, b]);
    DatabaseUtils.run(target, `INSERT INTO feedback_event (memory_id, event) VALUES (?, 'used')`, [a]);
    DatabaseUtils.run(target, `INSERT INTO memory_embedding (memory_id, dim) VALUES (?, 0)`, [b]);
    const before = dependentRowCounts(target);
    expect(Object.values(before).reduce((sum, n) => sum + n, 0)).toBeGreaterThanOrEqual(4);

    importMemoryJsonl(target, jsonl);

    expect(dependentRowCounts(target)).toEqual(before);
    expect(allMemoryRows(target)).toEqual(allMemoryRows(source));
  });

  it('imports a real 1.36.0 export with allowLegacySchema and reports the columns migrations 050 and 051 dropped', () => {
    const jsonl = readFileSync(join(import.meta.dirname, 'fixtures/memory-jsonl/export-1.36.0.jsonl'), 'utf8');

    expect(() => importMemoryJsonl(target, jsonl)).toThrow(/older than the target/);
    const result = importMemoryJsonl(target, jsonl, { allowLegacySchema: true });

    expect(result).toMatchObject({ memoryItems: 2, memoryRelations: 1, schemaVersion: '2.0' });
    expect(result.droppedColumns).toEqual(
      ['consolidation_score', 'g_value', 'object', 'predicate', 'subject', 'triple_extracted', 'triple_extracted_status', 'triple_extraction_metadata'].map(
        (c) => `memory_item.${c}`,
      ),
    );
    expect(DatabaseUtils.get(target, `SELECT content, importance FROM memory_item WHERE id = 'fx-a'`)).toEqual({
      content: 'fixture memory alpha',
      importance: 0.7,
    });
  });

  it('refuses an older export into a DB that already holds those memories', () => {
    const jsonl = readFileSync(join(import.meta.dirname, 'fixtures/memory-jsonl/export-1.36.0.jsonl'), 'utf8');
    importMemoryJsonl(target, jsonl, { allowLegacySchema: true });

    expect(() => importMemoryJsonl(target, jsonl, { allowLegacySchema: true })).toThrow(/2 of 2 already exist/);
  });

  it('refuses a dropped column in an older export made after the migration that dropped it', async () => {
    createTestMemory(source, { content: 'g_value came back by hand', type: 'semantic' });
    source.exec('ALTER TABLE memory_item ADD COLUMN g_value REAL');
    const jsonl = withManifestVersion(await exportMemoryJsonl(source), '60.0');

    expect(() => importMemoryJsonl(target, jsonl, { allowLegacySchema: true })).toThrow(/lacks columns present in the export: g_value/);
  });

  it('still refuses a column dropped by a migration when the export is not older than the target', async () => {
    createTestMemory(source, { content: 'same version, old column', type: 'semantic' });
    source.exec('ALTER TABLE memory_item ADD COLUMN g_value REAL');
    const jsonl = await exportMemoryJsonl(source);

    expect(() => importMemoryJsonl(target, jsonl, { allowLegacySchema: true })).toThrow(/lacks columns present in the export: g_value/);
  });

  it('refuses a target DB without a recorded schema version', async () => {
    const jsonl = await exportMemoryJsonl(source);
    const bare = await setupTestDatabase();
    try {
      expect(() => importMemoryJsonl(bare, jsonl)).toThrow(/no recorded schema version/);
    } finally {
      cleanupTestDatabase(bare);
    }
  });
});
