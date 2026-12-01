/**
 * #1905 — 같은 DB 를 올리는 두 실행기가 낡은 대기 목록으로 겹쳐 돌아도 남의 기록을 지우지 않고,
 * 버전마다 한 번만 적용한다. 두 연결이 두 프로세스를 대신한다(같은 파일, 따로 연 연결).
 */
import Database from 'better-sqlite3';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { diffSchemas, readSchemaShape } from '../../../../../../../scripts/lib/schema-diff.js';
import { closeDatabase, initializeDatabase } from '../init.js';
import { configureSqliteSession } from '../init-sqlite-session.js';
import { MigrationDetector } from './migration-detector.js';
import { MigrationRunner } from './migration-runner.js';
import type { Migration } from './types.js';

const FIXTURE = resolve(import.meta.dirname, '../../../../../../../tests/fixtures/upgrade-db/created-by-1.30.0-c.db.gz');
const RUN = { createBackup: true, autoRollback: true, validate: true } as const;

async function open(path: string): Promise<Database.Database> {
  const db = new Database(path);
  await configureSqliteSession(db);
  return db;
}

function recordCounts(db: Database.Database): Map<string, number> {
  const rows = db.prepare('SELECT version, COUNT(*) AS n FROM memento_schema_version GROUP BY version').all() as Array<{ version: string; n: number }>;
  return new Map(rows.map((r) => [r.version, r.n]));
}

describe('two migration runners on one DB with stale pending lists (#1905)', () => {
  let dir: string;
  let path: string;
  let all: Migration[];

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'memento-1905-'));
    path = join(dir, 'memory.db');
    writeFileSync(path, gunzipSync(readFileSync(FIXTURE)));
    all = (await new MigrationDetector().detectAllMigrations()).map((d) => d.migration);
    const db = await open(path);
    try {
      const upTo47 = (await new MigrationDetector().detectPendingMigrations(db)).pendingMigrations
        .map((d) => d.migration)
        .filter((m) => Number(m.version) <= 47);
      expect((await new MigrationRunner(db).runMigrations(upTo47, RUN)).every((r) => r.success)).toBe(true);
    } finally {
      db.close();
    }
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  async function expectSameAsFreshAndBootable(): Promise<void> {
    const db = new Database(path, { readonly: true });
    try {
      for (const migration of all) expect(recordCounts(db).get(migration.version), migration.version).toBe(1);
      const fresh = await initializeDatabase(join(dir, 'fresh.db'));
      const freshShape = readSchemaShape(fresh);
      closeDatabase(fresh);
      expect(diffSchemas(freshShape, readSchemaShape(db)).filter((d) => d.name !== 'memory_item.created_at')).toEqual([]);
    } finally {
      db.close();
    }
    closeDatabase(await initializeDatabase(path));
  }

  it('keeps the records of a runner that finished first (issue steps 1-5)', async () => {
    const late = await open(path);
    try {
      const stale = (await new MigrationDetector().detectPendingMigrations(late)).pendingMigrations.map((d) => d.migration);
      expect(stale[0]?.version).toBe('48.0');

      closeDatabase(await initializeDatabase(path));
      const results = await new MigrationRunner(late).runMigrations(stale, RUN);

      expect(results.every((r) => r.success), JSON.stringify(results.filter((r) => !r.success))).toBe(true);
    } finally {
      late.close();
    }

    await expectSameAsFreshAndBootable();
  });

  it('applies each version once when two runners take turns on stale lists', async () => {
    const a = await open(path);
    const b = await open(path);
    try {
      const staleA = (await new MigrationDetector().detectPendingMigrations(a)).pendingMigrations.map((d) => d.migration);
      const staleB = (await new MigrationDetector().detectPendingMigrations(b)).pendingMigrations.map((d) => d.migration);
      const firstPart = staleA.filter((m) => Number(m.version) <= 55);
      const rest = staleA.filter((m) => Number(m.version) > 55);

      const r1 = await new MigrationRunner(a).runMigrations(firstPart, RUN);
      const r2 = await new MigrationRunner(b).runMigrations(staleB, RUN);
      const r3 = await new MigrationRunner(a).runMigrations(rest, RUN);

      for (const results of [r1, r2, r3]) {
        expect(results.every((r) => r.success), JSON.stringify(results.filter((r) => !r.success))).toBe(true);
      }
    } finally {
      a.close();
      b.close();
    }

    await expectSameAsFreshAndBootable();
  });
});
