/**
 * #1876 — 옛 릴리스가 새로 만든 DB 를 지금 코드로 올리면 끝까지 올라간다.
 * fixture 는 그 태그 코드의 init 으로 만든 빈 DB(기억 행 없음)를 gzip 한 것이다(tests/fixtures/upgrade-db).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { closeDatabase, initializeDatabase } from '@memento/core';
import { MigrationDetector } from '../packages/memento-core/src/infrastructure/database/sqlite/migration/migration-detector.js';

const FIXTURES = join(import.meta.dirname, 'fixtures/upgrade-db');

function restoreFixture(dir: string, release: string): string {
  const path = join(dir, `${release}.db`);
  writeFileSync(path, gunzipSync(readFileSync(join(FIXTURES, `created-by-${release}.db.gz`))));
  return path;
}

function highestApplied(path: string): number {
  const db = new Database(path, { readonly: true });
  try {
    return (db.prepare('SELECT MAX(CAST(version AS REAL)) AS v FROM memento_schema_version').get() as { v: number }).v;
  } finally {
    db.close();
  }
}

function auditObjects(path: string): unknown[] {
  const db = new Database(path, { readonly: true });
  try {
    return db.prepare(`SELECT type, name, sql FROM sqlite_master WHERE tbl_name = 'audit_log' ORDER BY type, name`).all();
  } finally {
    db.close();
  }
}

describe('upgrade a DB created by an older release (#1876)', () => {
  let dir: string;
  let newest: number;
  const previousPrecheck = process.env.MEMENTO_DB_PRECHECK_OK;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'memento-upgrade-'));
    newest = (await new MigrationDetector().detectAllMigrations())
      .map(({ migration }) => Number(migration.version))
      .reduce((max, v) => Math.max(max, v), 0);
    // 043 은 운영자 사전 점검(`npm run db:pre-docker-deploy`) 표식을 요구한다. 그 점검을 마친 것으로 둔다.
    process.env.MEMENTO_DB_PRECHECK_OK = '1';
  });

  afterEach(() => {
    if (previousPrecheck === undefined) delete process.env.MEMENTO_DB_PRECHECK_OK;
    else process.env.MEMENTO_DB_PRECHECK_OK = previousPrecheck;
    rmSync(dir, { recursive: true, force: true });
  });

  it.each(['1.23.0', '1.29.0', '1.30.0-c', '2.3.10'])('upgrades a DB created by %s to the newest migration', async (release) => {
    const path = restoreFixture(dir, release);

    closeDatabase(await initializeDatabase(path));

    expect(highestApplied(path)).toBe(newest);
  });

  it.each(['1.29.0', '1.30.0-c'])('gives a %s DB the same audit_log as a DB whose upgrade really ran 040', async (release) => {
    const repaired = restoreFixture(dir, release);
    const reference = restoreFixture(dir, '1.23.0');

    closeDatabase(await initializeDatabase(repaired));
    closeDatabase(await initializeDatabase(reference));

    expect(auditObjects(repaired)).toEqual(auditObjects(reference));
    expect(auditObjects(repaired).length).toBeGreaterThanOrEqual(6);
  });
});
