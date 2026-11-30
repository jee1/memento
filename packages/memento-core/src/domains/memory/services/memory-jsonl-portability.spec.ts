/**
 * #1869 — 저장 표는 모두 export 형식에서의 처지가 정해져 있어야 한다.
 * 새 마이그레이션이 표를 더하면 MEMORY_JSONL_TABLE_CLASS 에 분류하기 전까지 이 시험이 실패한다.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDatabase, initializeDatabase } from '../../../infrastructure/database/sqlite/init.js';
import { readdirSync, readFileSync } from 'node:fs';
import { COLUMNS_DROPPED_BY_MIGRATIONS, MEMORY_JSONL_TABLE_CLASS } from './memory-jsonl-portability.js';

const MIGRATIONS_DIR = join(import.meta.dirname, '../../../infrastructure/database/sqlite/migration/migrations');

/** 번호 마이그레이션의 up() 이 지우는 memory_item, memory_relation 컬럼. */
function columnsDroppedInUp(): Array<{ table: 'memory_item' | 'memory_relation'; column: string; file: string }> {
  const found: Array<{ table: 'memory_item' | 'memory_relation'; column: string; file: string }> = [];
  for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{3}-.*\.ts$/.test(f) && !f.includes('.spec.'))) {
    const source = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
    const up = source.search(/async\s+up\s*\(/);
    if (up < 0) continue;
    const down = source.slice(up).search(/async\s+down\s*\(/);
    const body = source.slice(up, down < 0 ? undefined : up + down);
    for (const m of body.matchAll(/ALTER\s+TABLE\s+(memory_item|memory_relation)\s+DROP\s+COLUMN\s+(\w+)/gi)) {
      found.push({ table: m[1]!.toLowerCase() as 'memory_item' | 'memory_relation', column: m[2]!, file });
    }
  }
  return found;
}

function storedTables(db: Database.Database): string[] {
  const all = db.prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string; sql: string | null }>;
  const virtual = all.filter((t) => /^CREATE VIRTUAL TABLE/i.test(t.sql ?? '')).map((t) => t.name);
  return all
    .map((t) => t.name)
    .filter((name) => !name.startsWith('sqlite_'))
    .filter((name) => !virtual.some((v) => name === v || name.startsWith(`${v}_`)))
    .sort();
}

describe('memory JSONL table classification (#1869)', () => {
  let dir: string;
  let db: Database.Database;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'memento-jsonl-tables-'));
    db = await initializeDatabase(join(dir, 'fresh.db'));
  });

  afterAll(() => {
    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true });
  });

  it('classifies every stored table of a freshly initialized DB', () => {
    const unclassified = storedTables(db).filter((t) => !(t in MEMORY_JSONL_TABLE_CLASS));
    expect(unclassified).toEqual([]);
  });

  it('knows every memory_item or memory_relation column a migration drops, so old exports stay importable', () => {
    const unknown = columnsDroppedInUp().filter(({ table, column }) => !(column in COLUMNS_DROPPED_BY_MIGRATIONS[table]));
    expect(unknown).toEqual([]);
    expect(columnsDroppedInUp().length).toBeGreaterThanOrEqual(8);
  });

  it('lists no table that a fresh DB does not have', () => {
    const tables = new Set(storedTables(db));
    expect(Object.keys(MEMORY_JSONL_TABLE_CLASS).filter((t) => !tables.has(t))).toEqual([]);
  });
});
