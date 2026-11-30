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

type ExportedTable = 'memory_item' | 'memory_relation';

/**
 * 번호 마이그레이션(.ts 의 up(), .sql 전체)이 지우는 memory_item, memory_relation 컬럼.
 * 표를 새로 만들어 옮기는 재구성은 어떤 컬럼이 빠지는지 글로 알 수 없어 `<rebuild>` 로 돌려준다.
 * 컬럼 이름 바꾸기도 `<rename:옛이름>` 으로 돌려준다. 옛 export 의 옛 이름 컬럼이 거부되므로 import 가 새 이름으로 옮기게 고친 뒤 이 시험의 예외에 적는다.
 * 재구성 마이그레이션이 생기면 지운 컬럼을 목록에 넣고 이 시험의 예외에 그 파일을 적는다.
 */
function columnsDroppedByMigrations(): Array<{ table: ExportedTable; column: string; file: string }> {
  const found: Array<{ table: ExportedTable; column: string; file: string }> = [];
  for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{3}-.*\.(ts|sql)$/.test(f) && !f.includes('.spec.'))) {
    const source = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
    let body = source;
    if (file.endsWith('.ts')) {
      const up = source.search(/async\s+up\s*\(/);
      if (up < 0) continue;
      const down = source.slice(up).search(/async\s+down\s*\(/);
      body = source.slice(up, down < 0 ? undefined : up + down);
    }
    for (const m of body.matchAll(/ALTER\s+TABLE\s+(memory_item|memory_relation)\s+DROP\s+COLUMN\s+(\w+)/gi)) {
      found.push({ table: m[1]!.toLowerCase() as ExportedTable, column: m[2]!, file });
    }
    for (const m of body.matchAll(/ALTER\s+TABLE\s+(memory_item|memory_relation)\s+RENAME\s+COLUMN\s+(\w+)/gi)) {
      found.push({ table: m[1]!.toLowerCase() as ExportedTable, column: `<rename:${m[2]!}>`, file });
    }
    for (const m of body.matchAll(/(?:CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(memory_item|memory_relation)_\w*new\b|RENAME\s+TO\s+(memory_item|memory_relation)\b)/gi)) {
      found.push({ table: (m[1] ?? m[2])!.toLowerCase() as ExportedTable, column: '<rebuild>', file });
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
    const found = columnsDroppedByMigrations();
    const unknown = found.filter(({ table, column }) => !(column in COLUMNS_DROPPED_BY_MIGRATIONS[table]));
    expect(unknown).toEqual([]);
    expect(found.length).toBeGreaterThanOrEqual(8);
  });

  it('lists no table that a fresh DB does not have', () => {
    const tables = new Set(storedTables(db));
    expect(Object.keys(MEMORY_JSONL_TABLE_CLASS).filter((t) => !tables.has(t))).toEqual([]);
  });
});
