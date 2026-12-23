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
import { RelationTypeRegistrySeedsMigration } from '../packages/memento-core/src/infrastructure/database/sqlite/migration/migrations/038-relation-type-registry-seeds.js';
import { diffSchemas, diffSeedRows, readSchemaShape, readSeedRows, seededTables, type SchemaDifference } from '../scripts/lib/schema-diff.js';

/**
 * 올린 DB 와 새 DB 사이에 남아도 되는 차이 (#1882, #1883). 이 목록 밖의 차이는 시험이 실패한다.
 * - memory_item.created_at: 047(1.30.1) 이 schema.sql 의 기본값을 CURRENT_TIMESTAMP 에서 ISO strftime 으로 바꿨다.
 *   SQLite 는 표를 다시 만들지 않고 기본값을 바꿀 수 없다. 앱 코드의 memory_item INSERT 는 모두 created_at 을 직접 넣고
 *   (아래 시험이 고정), memory:import 는 export 행의 created_at 을 그대로 쓴다(export 는 모든 컬럼을 담는다).
 *   손으로 만든 JSONL 에 created_at 이 없을 때만 옛 기본값이 쓰인다.
 * - relation_type_registry 행: 038 은 1.29.0 에서 들어왔다. 1.29.0 부터 새 DB 는 038 을 실행하지 않고 기록만 해서 schema.sql 의
 *   옛 씨앗 행(VERSION_OF 없음)을 가졌다. 1.28.0 이전 판으로 만든 DB 는 올릴 때 038 이 실제로 돌아 새 DB 와 같아진다.
 *   #1882 에서 schema.sql 을 038 출력과 같게 고쳤지만, 1.29.0 부터 이 수정 전까지의 판으로 새로 만든 DB 는 옛 8행이 남는다.
 *   실행 코드는 이 표를 읽지 않는다.
 *   옛 행을 고치려면 새 마이그레이션이 필요하다(따로 정한다).
 * - rejection_gate_baseline 행 2개: 마이그레이션 066 이 기존 DB 에만 운영 측정 기준값을 넣는다(066 머리 주석). 새 DB 는 그 측정이
 *   없어 빈 표로 시작하는 것이 설계다.
 * - attachment_store_id 행: DB 마다 다른 무작위 값이다(#1937). 같으면 두 DB 의 첨부 복사본 폴더를 가르지 못한다.
 */
const MEMORY_ITEM_CREATED_AT: SchemaDifference = { change: 'differs', object: 'column', name: 'memory_item.created_at' };
// diffSeedRows 의 출력 순서(localeCompare)로 적는다.
const REGISTRY_SEEDED_BEFORE_038: SchemaDifference[] = [
  'BELONGS_TO',
  'CAUSES',
  'CONTRASTS_WITH',
  'DEPENDS_ON',
  'extracted_from',
  'FOLLOWS',
  'REFERENCES',
  'supported_by',
  'VERSION_OF',
].map((t) => ({
  change: t === 'VERSION_OF' ? ('missing' as const) : ('differs' as const),
  object: 'row' as const,
  name: `relation_type_registry/${t}`,
}));
const REJECTION_GATE_BASELINE_SEEDED_BY_066: SchemaDifference[] = [1, 2].map((id) => ({
  change: 'extra' as const,
  object: 'row' as const,
  name: `rejection_gate_baseline/${id}`,
}));
const ATTACHMENT_STORE_ID: SchemaDifference = { change: 'differs', object: 'row', name: 'attachment_store_id/1' };
const ALLOWED_DIFFERENCES: Record<string, SchemaDifference[]> = {
  '1.23.0': [MEMORY_ITEM_CREATED_AT, ATTACHMENT_STORE_ID, ...REJECTION_GATE_BASELINE_SEEDED_BY_066],
  '1.29.0': [MEMORY_ITEM_CREATED_AT, ATTACHMENT_STORE_ID, ...REJECTION_GATE_BASELINE_SEEDED_BY_066, ...REGISTRY_SEEDED_BEFORE_038],
  '1.30.0-c': [MEMORY_ITEM_CREATED_AT, ATTACHMENT_STORE_ID, ...REJECTION_GATE_BASELINE_SEEDED_BY_066, ...REGISTRY_SEEDED_BEFORE_038],
  '2.3.10': [ATTACHMENT_STORE_ID, ...REJECTION_GATE_BASELINE_SEEDED_BY_066, ...REGISTRY_SEEDED_BEFORE_038],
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

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'memento-upgrade-'));
    newest = (await new MigrationDetector().detectAllMigrations())
      .map(({ migration }) => Number(migration.version))
      .reduce((max, v) => Math.max(max, v), 0);
  });

  afterEach(() => {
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
    const db = new Database(upgraded, { readonly: true });
    try {
      // 새 DB 에 씨앗이 있는 표와, 마이그레이션만 씨앗을 넣는 표(올린 DB 에만 행이 있음)를 함께 본다
      const tables = [...new Set([...seededTables(fresh), ...seededTables(db)])].sort();
      const freshRows = readSeedRows(fresh, tables);
      expect([...diffSchemas(freshShape, readSchemaShape(db)), ...diffSeedRows(freshRows, readSeedRows(db, tables))]).toEqual(
        ALLOWED_DIFFERENCES[release],
      );
    } finally {
      db.close();
      closeDatabase(fresh);
    }
  });

  it('gives a fresh DB the relation_type_registry rows that migration 038 writes (#1882)', async () => {
    const db = await initializeDatabase(join(dir, 'fresh-038.db'));
    try {
      const read = () => db.prepare(`SELECT * FROM relation_type_registry ORDER BY type_name`).all().map((r) => {
        const { created_at: _createdAt, ...rest } = r as Record<string, unknown>;
        return rest;
      });
      const before = read();
      await new RelationTypeRegistrySeedsMigration().up(db);
      expect(before.length).toBeGreaterThan(0);
      expect(read()).toEqual(before);
    } finally {
      closeDatabase(db);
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
