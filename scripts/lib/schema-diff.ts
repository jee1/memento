/**
 * 두 SQLite DB 의 스키마 이름만 비교한다(#1883). 행 데이터는 읽지 않는다.
 * 표, 컬럼(이름, 타입, NOT NULL, 기본값, 기본 키), 인덱스(컬럼, 정렬 방향, unique, 부분 인덱스 조건), 트리거(이름, 표),
 * 가상 표(FTS5, vec0)의 이름을 본다. 가상 표의 부속 표와 sqlite_ 내부 객체는 뺀다.
 * 컬럼 순서는 보지 않는다(ALTER ADD 는 끝에 붙는다).
 * 보지 않는 것: CHECK, 표 수준 UNIQUE 와 FK, 트리거 본문, 가상 표의 DDL. ALTER 로 붙은 컬럼 때문에 표의 원문은
 * 새 DB 와 늘 다르므로 원문 비교로 잡지 못한다. 이것들의 회귀는 이 비교로 드러나지 않는다.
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
}

export interface SchemaDifference {
  change: 'missing' | 'extra' | 'differs';
  object: 'table' | 'column' | 'index' | 'trigger';
  name: string;
}

export function readSchemaShape(db: Database.Database): SchemaShape {
  const objects = db
    .prepare(`SELECT type, name, tbl_name AS tbl, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'`)
    .all() as Array<{ type: string; name: string; tbl: string; sql: string | null }>;
  const virtual = objects.filter((o) => o.type === 'table' && /^CREATE VIRTUAL TABLE/i.test(o.sql ?? '')).map((o) => o.name);
  const isVirtualFamily = (name: string) => virtual.some((v) => name === v || name.startsWith(`${v}_`));
  const shape: SchemaShape = { tables: new Map(), virtualTables: new Map(), indexes: new Map(), triggers: new Map() };
  for (const name of virtual) shape.virtualTables.set(name, name);
  for (const o of objects) {
    if (isVirtualFamily(o.tbl)) continue;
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
      const where = /\)\s*WHERE\s+([\s\S]+)$/i.exec(o.sql ?? '')?.[1]?.replace(/\s+/g, ' ').trim();
      shape.indexes.set(o.name, `${unique}${o.tbl}(${columns})${where ? ` WHERE ${where}` : ''}`);
    } else if (o.type === 'trigger') {
      shape.triggers.set(o.name, o.tbl);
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
  diffMap('table', reference.virtualTables, target.virtualTables, () => true, out);
  for (const [table, columns] of reference.tables) {
    const targetColumns = target.tables.get(table);
    if (!targetColumns) continue;
    const prefix = (m: Map<string, ColumnShape>) => new Map([...m].map(([c, v]) => [`${table}.${c}`, v]));
    diffMap('column', prefix(columns), prefix(targetColumns), (a, b) => JSON.stringify(a) === JSON.stringify(b), out);
  }
  diffMap('index', reference.indexes, target.indexes, (a, b) => a === b, out);
  diffMap('trigger', reference.triggers, target.triggers, (a, b) => a === b, out);
  return out.sort((a, b) => `${a.object}:${a.name}`.localeCompare(`${b.object}:${b.name}`));
}
