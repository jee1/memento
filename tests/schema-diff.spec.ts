/**
 * scripts/lib/schema-diff.ts 의 비교가 CHECK, UNIQUE, FK, 트리거 본문, 가상 표 DDL, 씨앗 행 차이를 잡는지 본다(#1882).
 */
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { diffSchemas, diffSeedRows, extractChecks, readSchemaShape, readSeedRows, seededTables } from '../scripts/lib/schema-diff.js';

interface Variant {
  check?: boolean;
  unique?: boolean;
  onDelete?: string;
  triggerValue?: string;
  ftsColumns?: string;
}

function ddl(v: Variant = {}): string {
  const ftsColumns = v.ftsColumns ?? 'kind, code';
  const triggerColumns = ftsColumns.split(',').map((c) => c.trim());
  const values = triggerColumns.map((c) => (c === 'code' && v.triggerValue ? v.triggerValue : `new.${c}`)).join(', ');
  return `
CREATE TABLE parent (id TEXT PRIMARY KEY);
CREATE TABLE item (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL${v.check === false ? '' : " CHECK (kind IN ('a', 'b'))"},
  parent_id TEXT REFERENCES parent(id) ON DELETE ${v.onDelete ?? 'CASCADE'},
  code TEXT${v.unique === false ? '' : ',\n  UNIQUE(code)'}
);
CREATE TABLE seed (name TEXT PRIMARY KEY, weight REAL, created_at TEXT);
INSERT INTO seed (name, weight, created_at) VALUES ('x', 1.0, '2020-01-01'), ('y', 2.0, '2020-01-01');
CREATE VIRTUAL TABLE item_fts USING fts5(${ftsColumns}, content='item', content_rowid='rowid');
CREATE TRIGGER item_ai AFTER INSERT ON item BEGIN INSERT INTO item_fts(rowid, ${triggerColumns.join(', ')}) VALUES (new.rowid, ${values}); END;
`;
}

const opened: Database.Database[] = [];

function open(sql: string): Database.Database {
  const db = new Database(':memory:');
  opened.push(db);
  db.exec(sql);
  return db;
}

function schemaDiff(reference: Database.Database, target: Database.Database) {
  return diffSchemas(readSchemaShape(reference), readSchemaShape(target));
}

describe('schema-diff (#1882)', () => {
  afterEach(() => {
    for (const db of opened.splice(0)) db.close();
  });

  it('reports nothing for the same DDL', () => {
    const a = open(ddl());
    const b = open(ddl());
    expect(schemaDiff(a, b)).toEqual([]);
    expect(diffSeedRows(readSeedRows(a, seededTables(a)), readSeedRows(b, seededTables(a)))).toEqual([]);
  });

  it('ignores whitespace, comments, IF NOT EXISTS and identifier quotes', () => {
    const a = open(ddl());
    const b = open(
      ddl()
        .replace(
          /CREATE TRIGGER item_ai[^\n]*\n/,
          `CREATE TRIGGER IF NOT EXISTS "item_ai"\n  AFTER INSERT ON "item" -- note\n  BEGIN /* body */\n    INSERT INTO "item_fts" ( rowid , kind , code )\n    VALUES ( new.rowid , new.kind , new.code ) ;\n  END;\n`,
        )
        .replace('CREATE VIRTUAL TABLE item_fts', 'CREATE VIRTUAL TABLE IF NOT EXISTS "item_fts"'),
    );
    expect(schemaDiff(a, b)).toEqual([]);
  });

  it('detects a missing CHECK', () => {
    expect(schemaDiff(open(ddl()), open(ddl({ check: false })))).toEqual([{ change: 'differs', object: 'constraint', name: 'item.check' }]);
  });

  it('detects a missing UNIQUE', () => {
    expect(schemaDiff(open(ddl()), open(ddl({ unique: false })))).toEqual([{ change: 'differs', object: 'constraint', name: 'item.unique' }]);
  });

  it('detects a different foreign key action', () => {
    expect(schemaDiff(open(ddl()), open(ddl({ onDelete: 'SET NULL' })))).toEqual([
      { change: 'differs', object: 'constraint', name: 'item.foreign_key' },
    ]);
  });

  it('detects a different trigger body', () => {
    expect(schemaDiff(open(ddl()), open(ddl({ triggerValue: 'NULL' })))).toEqual([{ change: 'differs', object: 'trigger', name: 'item_ai' }]);
  });

  it('detects a different virtual table DDL', () => {
    expect(schemaDiff(open(ddl()), open(ddl({ ftsColumns: 'kind' })))).toContainEqual({ change: 'differs', object: 'table', name: 'item_fts' });
  });

  it('detects a change inside a CHECK nested four parentheses deep', () => {
    const table = (n: number) => `CREATE TABLE v (s TEXT CHECK (s = '' OR (length(s) - length(replace(s, '.', '')) = ${n})));`;
    expect(schemaDiff(open(table(2)), open(table(3)))).toEqual([{ change: 'differs', object: 'constraint', name: 'v.check' }]);
  });

  it.each([
    ["CHECK (s IN ('a  b'))", "CHECK (s IN ('a b'))"],
    ["CHECK (s IN ('a = b'))", "CHECK (s IN ('a=b'))"],
    ["CHECK (s <> '--' AND s <> 'x')", "CHECK (s <> '--' AND s <> 'y')"],
    ["CHECK (s IN ('(', 'a'))", "CHECK (s IN ('(', 'b'))"],
  ])('keeps string literals as they are (%s)', (a, b) => {
    expect(schemaDiff(open(`CREATE TABLE v (s TEXT ${a}, w TEXT);`), open(`CREATE TABLE v (s TEXT ${b}, w TEXT);`))).toEqual([
      { change: 'differs', object: 'constraint', name: 'v.check' },
    ]);
  });

  it('extracts each CHECK without swallowing the columns after a parenthesis inside a string', () => {
    expect(extractChecks("CREATE TABLE v(s TEXT CHECK(s IN('(','a')),w TEXT CHECK(w IN('p')),z TEXT)")).toEqual([
      "CHECK(s IN('(','a'))",
      "CHECK(w IN('p'))",
    ]);
    expect(() => extractChecks('CREATE TABLE v(s TEXT CHECK(s IN(1)')).toThrow();
  });

  it('keeps the spaces inside a string in a partial index condition', () => {
    const index = (value: string) => `${ddl()}CREATE INDEX idx_item_kind ON item(kind) WHERE kind = '${value}';`;
    expect(schemaDiff(open(index('a  b')), open(index('a b')))).toEqual([
      { change: 'differs', object: 'index', name: 'idx_item_kind' },
    ]);
    expect(schemaDiff(open(index('a b')), open(index('a b').replace("WHERE kind = 'a b'", "WHERE  kind='a b'")))).toEqual([]);
  });

  it('reports a missing table once, without its constraints', () => {
    expect(schemaDiff(open(ddl()), open(ddl().replace('CREATE TABLE parent (id TEXT PRIMARY KEY);', '').replace(' REFERENCES parent(id) ON DELETE CASCADE', '')))).toEqual([
      { change: 'differs', object: 'constraint', name: 'item.foreign_key' },
      { change: 'missing', object: 'table', name: 'parent' },
    ]);
  });

  it('lists only seeded tables', () => {
    expect(seededTables(open(ddl()))).toEqual(['seed']);
  });

  describe('seed rows', () => {
    const rowsOf = (db: Database.Database) => readSeedRows(db, ['seed']);
    const reference = () => rowsOf(open(ddl()));

    it('detects a changed value', () => {
      const b = open(ddl());
      b.exec(`UPDATE seed SET weight = 3.0 WHERE name = 'y'`);
      expect(diffSeedRows(reference(), rowsOf(b))).toEqual([{ change: 'differs', object: 'row', name: 'seed/y' }]);
    });

    it('detects a missing row', () => {
      const b = open(ddl());
      b.exec(`DELETE FROM seed WHERE name = 'x'`);
      expect(diffSeedRows(reference(), rowsOf(b))).toEqual([{ change: 'missing', object: 'row', name: 'seed/x' }]);
    });

    it('detects an extra row', () => {
      const b = open(ddl());
      b.exec(`INSERT INTO seed (name, weight, created_at) VALUES ('z', 4.0, '2020-01-01')`);
      expect(diffSeedRows(reference(), rowsOf(b))).toEqual([{ change: 'extra', object: 'row', name: 'seed/z' }]);
    });

    it('ignores created_at', () => {
      const b = open(ddl());
      b.exec(`UPDATE seed SET created_at = '2030-05-05'`);
      expect(diffSeedRows(reference(), rowsOf(b))).toEqual([]);
    });

    it('keys a composite primary key so that commas in values cannot collide', () => {
      const a = open(`CREATE TABLE t (a TEXT, b TEXT, PRIMARY KEY (a, b)); INSERT INTO t VALUES ('a,b', 'c'), ('a', 'b,c');`);
      expect(readSeedRows(a, ['t']).size).toBe(2);
    });

    it('counts duplicate rows of a table without a primary key', () => {
      const a = open(`CREATE TABLE t (a TEXT); INSERT INTO t VALUES ('1');`);
      const b = open(`CREATE TABLE t (a TEXT); INSERT INTO t VALUES ('1'), ('1');`);
      expect(diffSeedRows(readSeedRows(a, ['t']), readSeedRows(b, ['t']))).toEqual([{ change: 'extra', object: 'row', name: 't/{"a":"1"}#2' }]);
    });

    it('keys rows of a table without a primary key by their JSON', () => {
      const a = open(`CREATE TABLE t (a TEXT, b TEXT, created_at TEXT); INSERT INTO t VALUES ('1', 'x', '2020'), ('2', 'y', '2020');`);
      const rows = readSeedRows(a, ['t']);
      expect([...rows.keys()]).toEqual(['t/{"a":"1","b":"x"}', 't/{"a":"2","b":"y"}']);
      // 시각만 다른 행은 같은 행으로 본다
      const b = open(`CREATE TABLE t (a TEXT, b TEXT, created_at TEXT); INSERT INTO t VALUES ('1', 'x', '2030'), ('2', 'y', '2030');`);
      expect(diffSeedRows(rows, readSeedRows(b, ['t']))).toEqual([]);
    });
  });
});
