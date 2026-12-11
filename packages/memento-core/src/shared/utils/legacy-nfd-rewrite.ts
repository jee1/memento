/**
 * #2026 전에 NFD 로 저장된 글을 NFC 로 고쳐 쓴다 (#2028). 마이그레이션 080(표 전체)과 memory:import(가져온 행)가
 * 같은 함수를 쓴다. 바뀌는 칸이 있는 행만 쓰고, 다시 돌리면 바뀌는 행이 없다.
 * 본문이 바뀐 행은 트리거가 FTS 행을 다시 만들고(memory_item_fts_update) 임베딩을 지운다
 * (memory_item_embedding_content_update). 지운 임베딩은 기동 때 embedding_reconciliation 이 다시 만든다.
 */
import type Database from 'better-sqlite3';
import { withSecureDelete } from './secure-delete-section.js';
import { toNfc, toNfcJson } from './unicode-nfc.js';

/** 글 그대로 맞추는 칸 */
const TEXT_COLUMNS = ['content', 'source', 'project_id', 'task_goal', 'workflow_name', 'skill_name'] as const;
/** JSON 을 직렬화한 글로 저장되는 칸 */
const JSON_COLUMNS = ['tags', 'steps', 'trigger_conditions', 'reflection_notes'] as const;
const MEMORY_COLUMNS = [...TEXT_COLUMNS, ...JSON_COLUMNS] as const;
type MemoryColumn = (typeof MEMORY_COLUMNS)[number];

/**
 * 저장된 글 하나를 NFC 로 맞춘다. JSON 으로 읽히는 값은 파싱한 뒤 맞춘다. 직렬화한 글에 글자 단계 NFC 를 걸면
 * \n 같은 이스케이프 뒤의 결합 부호가 합쳐져 JSON 이 깨지고, \uXXXX 로 쓴 NFD 는 파싱해야 글자가 된다.
 * 바꿀 것이 없으면 받은 값을 그대로 돌려준다(직렬화 모양도 그대로).
 */
function nfcStoredText(value: string, json: boolean): string {
  const text = toNfc(value);
  if (!json || (text === value && !value.includes('\\u'))) return text;
  // 파싱이나 직렬화가 실패하는 값(깨진 JSON, 호출 스택을 넘는 중첩)은 글 그대로 맞춘다. 한 행 때문에 080 이 매 기동 실패하지 않게
  try {
    const parsed: unknown = JSON.parse(value);
    const before = JSON.stringify(parsed);
    const after = JSON.stringify(toNfcJson(parsed));
    return after === before ? value : after;
  } catch {
    return text;
  }
}

export interface LegacyNfdRewriteResult {
  /** 한 칸이라도 바뀐 memory_item 행 수 */
  rows: number;
  /** 칸별로 바뀐 행 수 */
  columns: Record<MemoryColumn, number>;
  /** 본문을 NFC 로 바꾸니 같은 범위(type, owner, project, privacy)의 살아 있는 다른 행과 본문이 같아진 쌍. 지우거나 합치지 않는다 */
  sameContentPairs: number;
}

type MemoryRow = { rowid: number; id: string } & Record<MemoryColumn, string | null>;

/** memory_item 에서 NFC 로 바꾸면 달라지는 행을 찾는다(쓰지 않는다). ids 를 주면 그 행만, 주지 않으면 표 전체 */
export function scanLegacyNfdMemoryRows(
  db: Database.Database,
  ids?: readonly string[],
): { changed: MemoryRow[]; columns: Record<MemoryColumn, number> } {
  const columns = Object.fromEntries(MEMORY_COLUMNS.map((c) => [c, 0])) as Record<MemoryColumn, number>;
  const select = `SELECT rowid, id, ${MEMORY_COLUMNS.join(', ')} FROM memory_item`;
  const rows = (ids === undefined
    ? db.prepare(select).iterate()
    : db.prepare(`${select} WHERE id IN (SELECT value FROM json_each(?))`).iterate(JSON.stringify(ids))) as Iterable<MemoryRow>;

  const changed: MemoryRow[] = [];
  for (const row of rows) {
    let touched = false;
    const next = { ...row };
    for (const column of MEMORY_COLUMNS) {
      const value = row[column];
      if (value === null) continue;
      const fixed = nfcStoredText(value, (JSON_COLUMNS as readonly string[]).includes(column));
      if (fixed === value) continue;
      next[column] = fixed;
      columns[column] += 1;
      touched = true;
    }
    if (touched) changed.push(next);
  }
  return { changed, columns };
}

/** memory_item 의 NFD 칸을 NFC 로 고쳐 쓴다. ids 를 주면 그 행만, 주지 않으면 표 전체 */
export function rewriteLegacyNfdMemoryRows(db: Database.Database, ids?: readonly string[]): LegacyNfdRewriteResult {
  const { changed, columns } = scanLegacyNfdMemoryRows(db, ids);
  if (changed.length === 0) return { rows: 0, columns, sameContentPairs: 0 };

  const update = db.prepare(
    `UPDATE memory_item SET ${MEMORY_COLUMNS.map((c) => `${c} = ?`).join(', ')} WHERE rowid = ?`,
  );
  // 고쳐 쓴 행과 FTS 의 옛 NFD 칸도 0 으로 쓴다(이 구간만, 연결 기본값은 그대로)
  withSecureDelete(db, () => {
    for (const row of changed) update.run(...MEMORY_COLUMNS.map((c) => row[c]), row.rowid);
  });

  return { rows: changed.length, columns, sameContentPairs: countSameContentPairs(db, changed) };
}

/**
 * 본문이 바뀐 행과 같은 범위에서 본문이 같아진 살아 있는 다른 행의 쌍을 센다. memory_item 을 한 번만 훑도록
 * 바뀐 행을 임시 표(본문 색인)에 넣고 그 쪽을 안쪽으로 붙인다.
 */
function countSameContentPairs(db: Database.Database, changed: readonly MemoryRow[]): number {
  db.exec('CREATE TEMP TABLE IF NOT EXISTS nfc_rewritten (id TEXT PRIMARY KEY, content TEXT NOT NULL)');
  db.exec('CREATE INDEX IF NOT EXISTS temp.nfc_rewritten_content ON nfc_rewritten(content)');
  try {
    const insert = db.prepare('INSERT INTO nfc_rewritten (id, content) VALUES (?, ?)');
    for (const row of changed) if (row.content !== null) insert.run(row.id, row.content);
    const pairs = db
      .prepare(
        `SELECT a.id AS a, b.id AS b
         FROM memory_item b
         CROSS JOIN nfc_rewritten r ON r.content = b.content AND r.id <> b.id
         CROSS JOIN memory_item a ON a.id = r.id
         WHERE b.type = a.type AND b.owner_id IS a.owner_id AND b.project_id IS a.project_id
           AND b.privacy_scope IS a.privacy_scope
           AND COALESCE(a.is_deleted, 0) = 0 AND COALESCE(b.is_deleted, 0) = 0`,
      )
      .all() as Array<{ a: string; b: string }>;
    // 두 행이 모두 바뀌었으면 양쪽에서 한 번씩 잡힌다
    return new Set(pairs.map(({ a, b }) => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`))).size;
  } finally {
    db.exec('DROP TABLE IF EXISTS temp.nfc_rewritten');
  }
}

export interface KeyValueRewriteResult {
  rows: number;
  /** NFC 키가 같은 범위에 이미 있어 키는 그대로 두고 값만 고친 행. 유일 제약 때문에 둘 다 남기려면 키를 바꿀 수 없다 */
  keptKeys: number;
}

const KEY_VALUE_TABLES = {
  core_memory: { pk: 'core_id', scope: ['agent_id'] },
  knowledge_vault: { pk: 'vault_id', scope: ['agent_id', 'version'] },
} as const;

/** core_memory, knowledge_vault 의 key, value 를 NFC 로 고쳐 쓴다. 키가 이미 있는 NFC 키와 부딪히면 키는 그대로 둔다 */
export function rewriteLegacyNfdKeyValueRows(
  db: Database.Database,
  table: keyof typeof KEY_VALUE_TABLES,
): KeyValueRewriteResult {
  const { pk, scope } = KEY_VALUE_TABLES[table];
  const rows = db.prepare(`SELECT ${pk} AS pk, key, value, ${scope.join(', ')} FROM ${table}`).all() as Array<
    { pk: string; key: string; value: string | null } & Record<string, unknown>
  >;
  const taken = db.prepare(
    `SELECT 1 FROM ${table} WHERE key = ? AND ${scope.map((c) => `${c} IS ?`).join(' AND ')} AND ${pk} <> ?`,
  );
  const update = db.prepare(`UPDATE ${table} SET key = ?, value = ? WHERE ${pk} = ?`);
  let changed = 0;
  let keptKeys = 0;
  withSecureDelete(db, () => { for (const row of rows) {
    let key = toNfc(row.key);
    const value = row.value === null ? null : nfcStoredText(row.value, true);
    if (key !== row.key && taken.get(key, ...scope.map((c) => row[c]), row.pk)) {
      key = row.key;
      keptKeys += 1;
    }
    if (key === row.key && value === row.value) continue;
    update.run(key, value, row.pk);
    changed += 1;
  } });
  return { rows: changed, keptKeys };
}

/** 에이전트 승격 후보의 본문. fingerprint 는 받은 관찰 글에서 다시 계산되는 값이라 그대로 둔다 */
export function rewriteLegacyNfdPromotionCandidates(db: Database.Database): number {
  const rows = db.prepare('SELECT id, content FROM agent_memory_promotion_candidate').all() as Array<{ id: string; content: string }>;
  const update = db.prepare('UPDATE agent_memory_promotion_candidate SET content = ? WHERE id = ?');
  let changed = 0;
  withSecureDelete(db, () => {
    for (const row of rows) {
      const content = toNfc(row.content);
      if (content === row.content) continue;
      update.run(content, row.id);
      changed += 1;
    }
  });
  return changed;
}
