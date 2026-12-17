/**
 * 두 SQLite DB 의 스키마를 비교한다(#1883, #1882).
 * 표, 컬럼(이름, 타입, NOT NULL, 기본값, 기본 키), 인덱스(컬럼, 정렬 방향, unique, 부분 인덱스 조건),
 * 제약(표마다 CHECK 절, UNIQUE/PK 색인의 칸, FK), 트리거(표와 정규화한 본문), 가상 표(FTS5, vec0)의 정규화한 DDL 을 본다.
 * 가상 표의 부속 표와 sqlite_ 내부 객체는 뺀다. 컬럼 순서는 보지 않는다(ALTER ADD 는 끝에 붙는다).
 * 표의 원문 전체는 비교하지 않는다. ALTER 로 붙은 컬럼 때문에 새 DB 와 늘 다르기 때문이다.
 * 행 자료(씨앗 행)는 readSchemaShape 이 아니라 seededTables, readSeedRows, diffSeedRows 로 따로 본다.
 * 정규화는 작은따옴표 문자열 안을 그대로 둔다(부분 색인 조건 포함).
 *
 * 보지 않는 것(차이가 있어도 0건으로 나온다):
 * - AUTOINCREMENT, WITHOUT ROWID(한 표만 잡힐 때가 있다), STRICT, 생성 칸(유무와 식), 칸과 UNIQUE 의 COLLATE,
 *   UNIQUE 의 ON CONFLICT, FK 의 DEFERRABLE, 복합 FK 1개와 단일 FK 2개의 구별, view.
 * - 큰따옴표 문자열 안의 공백(트리거 본문), 가상 표 이름으로 시작하는 일반 표(부속 표로 보고 뺀다),
 *   따옴표가 든 대괄호 식별자([a']) 뒤에 오는 CHECK 안 문자열의 차이.
 * 이것이 필요해지면 그 종류를 더하고 이 목록에서 지운다.
 */
import type Database from 'better-sqlite3';

interface ColumnShape {
  type: string;
  notnull: number;
  dflt: string | null;
  pk: number;
}

export interface SchemaShape {
  tables: Map<string, Map<string, ColumnShape>>;
  virtualTables: Map<string, string>;
  indexes: Map<string, string>;
  triggers: Map<string, string>;
  constraints: Map<string, string>;
}

export interface SchemaDifference {
  change: 'missing' | 'extra' | 'differs';
  object: 'table' | 'column' | 'index' | 'trigger' | 'constraint' | 'row';
  name: string;
}

interface SqlPiece {
  literal: boolean;
  text: string;
}

/**
 * SQL 을 작은따옴표 문자열과 그 밖의 조각으로 나눈다. 줄 주석(`--`)과 블록 주석은 공백 하나로 바꾸고, 큰따옴표 식별자는
 * 안의 글자를 그대로 둔다. 문자열 안의 `''` 는 이스케이프다. 문자열 안의 괄호, 공백, `--` 를 바깥 구문으로 읽지 않으려고 쓴다.
 */
function splitSql(sql: string): SqlPiece[] {
  const pieces: SqlPiece[] = [];
  let code = '';
  let i = 0;
  const flush = () => {
    if (code) pieces.push({ literal: false, text: code });
    code = '';
  };
  while (i < sql.length) {
    const c = sql[i]!;
    if (c === "'") {
      let j = i + 1;
      while (j < sql.length && !(sql[j] === "'" && sql[j + 1] !== "'")) j += sql[j] === "'" ? 2 : 1;
      flush();
      pieces.push({ literal: true, text: sql.slice(i, j + 1) });
      i = j + 1;
    } else if (c === '"') {
      let j = i + 1;
      while (j < sql.length && !(sql[j] === '"' && sql[j + 1] !== '"')) j += sql[j] === '"' ? 2 : 1;
      code += sql.slice(i, j + 1);
      i = j + 1;
    } else if (c === '-' && sql[i + 1] === '-') {
      const end = sql.indexOf('\n', i);
      code += ' ';
      i = end === -1 ? sql.length : end;
    } else if (c === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      code += ' ';
      i = end === -1 ? sql.length : end + 2;
    } else {
      code += c;
      i++;
    }
  }
  flush();
  return pieces;
}

/**
 * DDL 비교용 정규화: 주석, 공백, IF NOT EXISTS, 식별자 큰따옴표를 지운다. 작은따옴표 문자열 안은 그대로 둔다.
 * 키워드 대소문자는 맞추지 않는다(다르면 차이로 나와 놓치지 않는 쪽으로 틀린다).
 */
export function normalizeSql(sql: string): string {
  return splitSql(sql)
    .map((p) =>
      p.literal
        ? p.text
        : p.text
            .replace(/\s+/g, ' ')
            .replace(/\s*([(),;=<>])\s*/g, '$1')
            .replace(/\bIF NOT EXISTS /gi, '')
            .replace(/"([A-Za-z_][A-Za-z0-9_]*)"/g, '$1'),
    )
    .join('')
    .trim()
    .replace(/;+$/, '')
    .trim();
}

/** 정규화한 표 정의에서 CHECK(...) 절을 모두 뽑는다. 괄호 깊이는 문자열 밖만 센다. 짝이 맞지 않으면 던진다. */
export function extractChecks(normalized: string): string[] {
  const checks: string[] = [];
  let inside: { start: number; depth: number } | null = null;
  let offset = 0;
  for (const piece of splitSql(normalized)) {
    if (!piece.literal) {
      const text = piece.text;
      for (let k = 0; k < text.length; k++) {
        const at = offset + k;
        if (!inside) {
          if (/^CHECK\(/i.test(text.slice(k, k + 6)) && !/[A-Za-z0-9_]/.test(normalized[at - 1] ?? '')) {
            inside = { start: at, depth: 1 };
            k += 5;
          }
        } else if (text[k] === '(') {
          inside.depth++;
        } else if (text[k] === ')' && --inside.depth === 0) {
          checks.push(normalized.slice(inside.start, at + 1));
          inside = null;
        }
      }
    }
    offset += piece.text.length;
  }
  if (inside) throw new Error(`CHECK 절의 괄호 짝이 맞지 않는다: ${normalized.slice(inside.start, inside.start + 80)}`);
  return checks;
}

interface MasterObject {
  type: string;
  name: string;
  tbl: string;
  sql: string | null;
}

function readMaster(db: Database.Database): MasterObject[] {
  return db.prepare(`SELECT type, name, tbl_name AS tbl, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'`).all() as MasterObject[];
}

function virtualTableNames(objects: MasterObject[]): string[] {
  return objects.filter((o) => o.type === 'table' && /^CREATE VIRTUAL TABLE/i.test(o.sql ?? '')).map((o) => o.name);
}

/** 가상 표 자신이거나 그 부속 표(`<가상 표>_...`)인가. */
function isVirtualFamily(virtual: string[], name: string): boolean {
  return virtual.some((v) => name === v || name.startsWith(`${v}_`));
}

function readConstraints(db: Database.Database, table: string, sql: string | null, out: Map<string, string>): void {
  const checks = extractChecks(normalizeSql(sql ?? '')).sort();
  out.set(`${table}.check`, JSON.stringify(checks));
  const uniques = (
    db.prepare(`SELECT name FROM pragma_index_list(?) WHERE origin IN ('u', 'pk')`).all(table) as Array<{ name: string }>
  )
    .map((i) =>
      (db.prepare(`SELECT name FROM pragma_index_info(?) ORDER BY seqno`).all(i.name) as Array<{ name: string | null }>)
        .map((c) => c.name ?? '<expr>')
        .join(','),
    )
    .sort();
  out.set(`${table}.unique`, JSON.stringify(uniques));
  const fks = (
    db.prepare(`SELECT "table", "from", "to", on_update, on_delete FROM pragma_foreign_key_list(?)`).all(table) as Array<{
      table: string;
      from: string;
      to: string | null;
      on_update: string;
      on_delete: string;
    }>
  )
    .map((f) => [f.table, f.from, f.to, f.on_update, f.on_delete].join(':'))
    .sort();
  out.set(`${table}.foreign_key`, JSON.stringify(fks));
}

export function readSchemaShape(db: Database.Database): SchemaShape {
  const objects = readMaster(db);
  const virtual = virtualTableNames(objects);
  const shape: SchemaShape = { tables: new Map(), virtualTables: new Map(), indexes: new Map(), triggers: new Map(), constraints: new Map() };
  for (const o of objects) if (virtual.includes(o.name)) shape.virtualTables.set(o.name, normalizeSql(o.sql ?? ''));
  for (const o of objects) {
    if (isVirtualFamily(virtual, o.tbl)) continue;
    if (o.type === 'table') {
      const columns = new Map<string, ColumnShape>();
      for (const c of db.prepare(`SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info(?)`).all(o.name) as Array<{
        name: string;
        type: string;
        notnull: number;
        dflt_value: string | null;
        pk: number;
      }>) {
        columns.set(c.name, { type: c.type.toUpperCase(), notnull: c.notnull, dflt: c.dflt_value, pk: c.pk });
      }
      shape.tables.set(o.name, columns);
      readConstraints(db, o.name, o.sql, shape.constraints);
    } else if (o.type === 'index') {
      const columns = (
        db.prepare(`SELECT name, "desc", coll FROM pragma_index_xinfo(?) WHERE key = 1 ORDER BY seqno`).all(o.name) as Array<{
          name: string | null;
          desc: number;
          coll: string;
        }>
      )
        .map((c) => `${c.name ?? '<expr>'}${c.desc ? ' DESC' : ''}${c.coll && c.coll !== 'BINARY' ? ` COLLATE ${c.coll}` : ''}`)
        .join(',');
      const unique = /^CREATE UNIQUE INDEX/i.test(o.sql ?? '') ? 'unique ' : '';
      const rawWhere = /\)\s*WHERE\s+([\s\S]+)$/i.exec(o.sql ?? '')?.[1];
      const where = rawWhere ? normalizeSql(rawWhere) : undefined;
      shape.indexes.set(o.name, `${unique}${o.tbl}(${columns})${where ? ` WHERE ${where}` : ''}`);
    } else if (o.type === 'trigger') {
      shape.triggers.set(o.name, `${o.tbl}|${normalizeSql(o.sql ?? '')}`);
    }
  }
  return shape;
}

function diffMap<V>(
  object: SchemaDifference['object'],
  reference: Map<string, V>,
  target: Map<string, V>,
  same: (a: V, b: V) => boolean,
  out: SchemaDifference[],
): void {
  for (const [name, value] of reference) {
    const other = target.get(name);
    if (other === undefined) out.push({ change: 'missing', object, name });
    else if (!same(value, other)) out.push({ change: 'differs', object, name });
  }
  for (const name of target.keys()) if (!reference.has(name)) out.push({ change: 'extra', object, name });
}

/** reference(정답)에 비해 target 에 없는 것, 더 있는 것, 다른 것. 이름 순. */
export function diffSchemas(reference: SchemaShape, target: SchemaShape): SchemaDifference[] {
  const out: SchemaDifference[] = [];
  const tableNames = new Map([...reference.tables.keys()].map((t) => [t, t]));
  const targetTableNames = new Map([...target.tables.keys()].map((t) => [t, t]));
  diffMap('table', tableNames, targetTableNames, () => true, out);
  diffMap('table', reference.virtualTables, target.virtualTables, (a, b) => a === b, out);
  for (const [table, columns] of reference.tables) {
    const targetColumns = target.tables.get(table);
    if (!targetColumns) continue;
    const prefix = (m: Map<string, ColumnShape>) => new Map([...m].map(([c, v]) => [`${table}.${c}`, v]));
    diffMap('column', prefix(columns), prefix(targetColumns), (a, b) => JSON.stringify(a) === JSON.stringify(b), out);
  }
  diffMap('index', reference.indexes, target.indexes, (a, b) => a === b, out);
  diffMap('trigger', reference.triggers, target.triggers, (a, b) => a === b, out);
  // 한쪽에만 있는 표는 표 차이로 이미 나오므로 제약은 양쪽에 다 있는 표만 견준다
  const both = (m: Map<string, string>) =>
    new Map([...m].filter(([name]) => reference.tables.has(name.slice(0, name.lastIndexOf('.'))) && target.tables.has(name.slice(0, name.lastIndexOf('.')))));
  diffMap('constraint', both(reference.constraints), both(target.constraints), (a, b) => a === b, out);
  return out.sort((a, b) => `${a.object}:${a.name}`.localeCompare(`${b.object}:${b.name}`));
}

/**
 * 행이 있는 일반 표(memento_schema_version, 가상 표와 부속 표, sqlite_ 제외)의 이름. 새 DB 에 넣는 씨앗 행이 있는 표를 고른다.
 * 마이그레이션만 씨앗을 넣는 표도 보려면 비교하는 두 DB 의 결과를 합쳐 쓴다.
 */
export function seededTables(db: Database.Database): string[] {
  const objects = readMaster(db);
  const virtual = virtualTableNames(objects);
  return objects
    .filter((o) => o.type === 'table' && o.name !== 'memento_schema_version' && !isVirtualFamily(virtual, o.name))
    .map((o) => o.name)
    .filter((t) => (db.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(t)}`).get() as { n: number }).n > 0)
    .sort();
}

/**
 * 그 표들의 행. 키는 `${table}/${기본 키 값}`(복합 기본 키는 값들의 JSON 배열, 기본 키가 없으면 행 JSON 에 같은 행 순번을 붙임),
 * 값은 이름이 _at 으로 끝나는 칸(만든 시각, 고친 시각)을 뺀 행의 JSON.
 */
export function readSeedRows(db: Database.Database, tables: string[]): Map<string, string> {
  const rows = new Map<string, string>();
  const existing = new Set(readMaster(db).filter((o) => o.type === 'table').map((o) => o.name));
  for (const table of tables) {
    if (!existing.has(table)) continue;
    const pk = (db.prepare(`SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk`).all(table) as Array<{ name: string }>).map((c) => c.name);
    const seen = new Map<string, number>();
    for (const row of db.prepare(`SELECT * FROM ${quoteIdent(table)}`).all() as Array<Record<string, unknown>>) {
      const kept = Object.fromEntries(Object.entries(row).filter(([k]) => !k.endsWith('_at')).sort(([a], [b]) => a.localeCompare(b)));
      const json = JSON.stringify(kept);
      let key: string;
      if (pk.length === 1) key = String(row[pk[0]!]);
      else if (pk.length > 1) key = JSON.stringify(pk.map((c) => row[c]));
      else {
        const n = (seen.get(json) ?? 0) + 1;
        seen.set(json, n);
        key = n === 1 ? json : `${json}#${n}`;
      }
      rows.set(`${table}/${key}`, json);
    }
  }
  return rows;
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** 없는 행, 더 있는 행, 다른 행을 object 'row' 로. 이름 순. */
export function diffSeedRows(reference: Map<string, string>, target: Map<string, string>): SchemaDifference[] {
  const out: SchemaDifference[] = [];
  diffMap('row', reference, target, (a, b) => a === b, out);
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
