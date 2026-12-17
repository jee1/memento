import type Database from 'better-sqlite3';

/** vec 표 이름의 단일 원본. vec-schema 와 주인 없는 행 정리가 함께 쓴다. */
export const VEC_TABLE_NAMES = {
  tfidf: 'memory_item_vec_tfidf',
  minilm: 'memory_item_vec_minilm',
  openai: 'memory_item_vec_openai',
  gemini: 'memory_item_vec_gemini',
  mock: 'memory_item_vec_mock',
} as const;

/** vec 표의 rowid 는 memory_embedding.id 다. 그 id 가 없으면 주인 없는 행이다. */
const ORPHAN_VEC_CONDITION = 'rowid NOT IN (SELECT id FROM memory_embedding)';

/**
 * vec0 가상 테이블은 sqlite-vec 확장이 로드돼 있어야 열린다. 확장 없이 뜬 DB에서는
 * 정리할 인덱스 자체가 없으므로 조용히 건너뛴다.
 */
function isQueryable(db: Database.Database, table: string): boolean {
  try {
    db.prepare(`SELECT rowid FROM ${table} LIMIT 1`).get();
    return true;
  } catch {
    return false;
  }
}

/** deleteOrphanVecRows 가 지울 행 수. 지우지 않는다. */
export function countOrphanVecRows(db: Database.Database): number {
  let count = 0;
  for (const table of Object.values(VEC_TABLE_NAMES)) {
    if (!isQueryable(db, table)) continue;
    const row = db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE ${ORPHAN_VEC_CONDITION}`).get() as { c: number };
    count += row.c;
  }
  return count;
}

export function deleteOrphanVecRows(db: Database.Database): number {
  let deleted = 0;
  for (const table of Object.values(VEC_TABLE_NAMES)) {
    if (!isQueryable(db, table)) continue;
    deleted += db.prepare(`DELETE FROM ${table} WHERE ${ORPHAN_VEC_CONDITION}`).run().changes;
  }
  return deleted;
}
