/**
 * JSONL memory export/import round-trip (#668, #1869)
 *
 * 실제 경로만 쓴다: initializeDatabase 로 만든 원본과 대상, exportMemoryJsonl, importMemoryJsonl.
 * 옛 시험은 손으로 적은 버전 상수를 적는 sync export 를 써서, 037 뒤 모든 export 가 거부되는 것을 못 잡았다.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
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
