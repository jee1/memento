import type Database from 'better-sqlite3';

/** 마이그레이션 045 와 재색인이 함께 쓴다. 새 vec 표를 더하면 여기에도 더한다. */
const VEC_TABLES = [
  'memory_item_vec_tfidf',
  'memory_item_vec_minilm',
  'memory_item_vec_openai',
  'memory_item_vec_gemini',
  'memory_item_vec_mock',
];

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
  for (const table of VEC_TABLES) {
    if (!isQueryable(db, table)) continue;
    const row = db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE ${ORPHAN_VEC_CONDITION}`).get() as { c: number };
    count += row.c;
  }
  return count;
}

export function deleteOrphanVecRows(db: Database.Database): number {
  let deleted = 0;
  for (const table of VEC_TABLES) {
    if (!isQueryable(db, table)) continue;
    deleted += db.prepare(`DELETE FROM ${table} WHERE ${ORPHAN_VEC_CONDITION}`).run().changes;
  }
  return deleted;
}
