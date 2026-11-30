/**
 * #1876 — 옛 릴리스가 새로 만든 DB 를 지금 코드로 올리면 끝까지 올라간다.
 * fixture 는 그 태그 코드의 init 으로 만든 빈 DB(기억 행 없음)를 gzip 한 것이다(tests/fixtures/upgrade-db).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { closeDatabase, createMementoCore, createToolContext, initializeDatabase, shutdownServices } from '@memento/core';
import { RememberTool } from '../packages/memento-core/src/domains/memory/remember/remember-tool.js';
import { MigrationDetector } from '../packages/memento-core/src/infrastructure/database/sqlite/migration/migration-detector.js';
import { diffSchemas, readSchemaShape, type SchemaDifference } from '../scripts/lib/schema-diff.js';

/**
 * 올린 DB 와 새 DB 사이에 남아도 되는 차이 (#1882, #1883). 이 목록 밖의 차이는 시험이 실패한다.
 * - memory_item.created_at: 047(1.30.1) 이 schema.sql 의 기본값을 CURRENT_TIMESTAMP 에서 ISO strftime 으로 바꿨다.
 *   SQLite 는 표를 다시 만들지 않고 기본값을 바꿀 수 없다. 앱 코드의 memory_item INSERT 는 모두 created_at 을 직접 넣고
 *   (아래 시험이 고정), memory:import 는 export 행의 created_at 을 그대로 쓴다(export 는 모든 컬럼을 담는다).
 *   손으로 만든 JSONL 에 created_at 이 없을 때만 옛 기본값이 쓰인다.
 */
const ALLOWED_DIFFERENCES: Record<string, SchemaDifference[]> = {
  '1.23.0': [{ change: 'differs', object: 'column', name: 'memory_item.created_at' }],
  '1.29.0': [{ change: 'differs', object: 'column', name: 'memory_item.created_at' }],
  '1.30.0-c': [{ change: 'differs', object: 'column', name: 'memory_item.created_at' }],
  '2.3.10': [],
};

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

  it.each(Object.keys(ALLOWED_DIFFERENCES))('leaves a %s DB with the same schema as a fresh DB, apart from the listed differences (#1883)', async (release) => {
    const upgraded = restoreFixture(dir, release);
    closeDatabase(await initializeDatabase(upgraded));
    const fresh = await initializeDatabase(join(dir, 'fresh.db'));
    const freshShape = readSchemaShape(fresh);
    closeDatabase(fresh);

    const db = new Database(upgraded, { readonly: true });
    try {
      expect(diffSchemas(freshShape, readSchemaShape(db))).toEqual(ALLOWED_DIFFERENCES[release]);
    } finally {
      db.close();
    }
  });

  it('saves a core memory through remember after upgrading a 1.29.0 DB (#1883)', async () => {
    const core = await createMementoCore({ dbPath: restoreFixture(dir, '1.29.0') });
    try {
      const result = await new RememberTool().handle(
        { type: 'core', key: 'synthetic-check', value: 'synthetic value for #1883' },
        createToolContext(core.db, core.services),
      );
      expect(result.isError).toBeFalsy();
      expect(core.db.prepare(`SELECT version FROM core_memory WHERE key = 'synthetic-check'`).get()).toEqual({ version: 1 });
    } finally {
      await shutdownServices(core.services);
      closeDatabase(core.db);
    }
  });

  it('keeps every memory_item INSERT supplying created_at, so the old column default is never used', () => {
    const offenders: string[] = [];
    const roots = ['packages/memento-core/src', 'packages/memento-server/src'];
    const walk = (d: string): string[] =>
      readdirSync(d, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? (['__tests__', 'test', 'migrations'].includes(e.name) ? [] : walk(join(d, e.name))) : [join(d, e.name)],
      );
    for (const file of roots.flatMap((r) => walk(join(import.meta.dirname, '..', r))).filter((f) => f.endsWith('.ts') && !f.includes('.spec.'))) {
      for (const m of readFileSync(file, 'utf8').matchAll(/INSERT\s+(?:OR\s+\w+\s+)?INTO\s+memory_item\s*\(([^)]*)\)/gi)) {
        if (!m[1]!.includes('created_at')) offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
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
