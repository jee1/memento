import { describe, expect, it } from 'vitest';
import { checkMemoryRowFilters } from './check-memory-row-filters.js';

const rules = (text: string): string[] => checkMemoryRowFilters('a.ts', text).map((f) => `${f.rule}:${f.line}`);

describe('checkMemoryRowFilters 잡는 예', () => {
  it('지운 행을 안 거르는 목록 조회는 표 이름이 있는 줄을 가리킨다', () => {
    expect(rules('db.prepare(`\n  SELECT id\n  FROM memory_item\n  WHERE type = ?`);')).toEqual(['missing-is-deleted:3']);
  });

  it('자기만 빼는 id != ? 조회와 JOIN', () => {
    expect(rules("run('SELECT id FROM memory_item WHERE id != ?');")).toEqual(['missing-is-deleted:1']);
    expect(rules("run('SELECT t.x FROM tag t JOIN memory_item m ON m.id = t.memory_id');")).toEqual(['missing-is-deleted:1']);
  });

  it('벡터 종류를 안 거르는 조회', () => {
    expect(rules("run('SELECT embedding FROM memory_embedding WHERE memory_id = ?');")).toEqual(['missing-projection-type:1']);
  });

  it('다른 메서드에 있는 조건은 쳐 주지 않는다', () => {
    const text = "class R {\n a() { return 'SELECT 1 FROM memory_item'; }\n b() { return 'AND is_deleted = 0'; }\n}";
    expect(rules(text)).toEqual(['missing-is-deleted:2']);
  });

  it('+ 로 이은 SQL 은 하나로 보고 표 이름이 있는 줄을 가리킨다', () => {
    expect(rules("run('SELECT id ' +\n  'FROM memory_item ' +\n  'WHERE type = ?');")).toEqual(['missing-is-deleted:2']);
  });

  it('함수 밖 상수는 다른 상수의 조건을 쳐 주지 않는다', () => {
    expect(rules("const A = 'SELECT id FROM memory_item';\nconst B = 'SELECT id FROM memory_item WHERE is_deleted = 0';")).toEqual(['missing-is-deleted:1']);
  });

  it('같이 묶은 다른 표의 id 조건은 한 행 조회가 아니다', () => {
    expect(rules("run('SELECT m.id FROM memory_item m JOIN project p ON p.id = m.pid WHERE p.id = ?');")).toEqual(['missing-is-deleted:1']);
  });
});

describe('checkMemoryRowFilters 안 잡는 예', () => {
  it('조건이 SQL 에 있거나 같은 함수에서 이어 붙는다', () => {
    expect(rules("run('SELECT id FROM memory_item WHERE COALESCE(is_deleted, 0) = 0');")).toEqual([]);
    expect(rules("function f() { let q = 'SELECT id FROM memory_item WHERE 1=1'; q += ' AND is_deleted = 0'; return q; }")).toEqual([]);
    expect(rules('function f() { const w = buildMemoryFilterSql(x); return `SELECT id FROM memory_item WHERE ${w}`; }')).toEqual([]);
  });

  it('끼워 넣은 같은 파일 상수에 조건이 있다', () => {
    expect(rules("const LIVE = 'COALESCE(mi.is_deleted, 0) = 0';\nfunction f() { return `SELECT mi.id FROM memory_item mi WHERE ${LIVE}`; }")).toEqual([]);
  });

  it('이름 바인딩이나 별칭으로 한 행만 집는 조회', () => {
    expect(rules("run('SELECT type FROM memory_item WHERE id = @id');\nrun('SELECT m.type FROM memory_item m JOIN tag t ON t.mid = m.id WHERE m.id = ?');")).toEqual([]);
  });

  it('한 행만 집는 조회, 다른 표, 쓰는 SQL, 주석', () => {
    expect(rules("run('SELECT type FROM memory_item WHERE id = ?');")).toEqual([]);
    expect(rules("run('SELECT rowid FROM memory_item_fts');")).toEqual([]);
    expect(rules("run('DELETE FROM memory_embedding WHERE memory_id IN (SELECT id FROM memory_item)');")).toEqual([]);
    expect(rules('// SELECT id FROM memory_item\nrun();')).toEqual([]);
  });
});
