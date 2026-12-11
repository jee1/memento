/**
 * #2026 전에 NFD 로 저장된 글을 NFC 로 고쳐 쓴다 (#2028). 마이그레이션 080(표 전체)과 memory:import(가져온 행)가
 * 같은 함수를 쓴다. 바뀌는 칸이 있는 행만 쓰고, 다시 돌리면 바뀌는 행이 없다.
 * 본문이 바뀐 행은 트리거가 FTS 행을 다시 만들고(memory_item_fts_update) 임베딩을 지운다
 * (memory_item_embedding_content_update). 지운 임베딩은 embedding_reconciliation 잡이 다시 만든다.
 * 본문 sha256 에 묶인 대체 판정 기록(memory_supersede_candidate, memory_supersede_event)은 옛 해시를 새 해시로 옮긴다.
 */
import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { withSecureDelete } from './secure-delete-section.js';
import { toNfc, toNfcJsonText } from './unicode-nfc.js';

/** 글 그대로 맞추는 칸 */
const TEXT_COLUMNS = ['content', 'source', 'project_id', 'task_goal', 'workflow_name', 'skill_name'] as const;
/** JSON 을 직렬화한 글로 저장되는 칸 */
const JSON_COLUMNS = ['tags', 'steps', 'trigger_conditions', 'reflection_notes'] as const;
const MEMORY_COLUMNS = [...TEXT_COLUMNS, ...JSON_COLUMNS] as const;
type MemoryColumn = (typeof MEMORY_COLUMNS)[number];

function nfcStoredText(value: string, column: MemoryColumn): string {
  return (JSON_COLUMNS as readonly string[]).includes(column) ? toNfcJsonText(value) : toNfc(value);
}

const sha256Hex = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

export interface LegacyNfdRewriteResult {
  /** 한 칸이라도 바뀐 memory_item 행 수 */
  rows: number;
  /** 칸별로 바뀐 행 수 */
  columns: Record<MemoryColumn, number>;
  /** 본문을 NFC 로 바꾸니 같은 범위(type, owner, project, privacy)의 살아 있는 다른 행과 본문이 같아진 쌍. 지우거나 합치지 않는다 */
  sameContentPairs: number;
}

/** 바뀐 행: 바뀐 칸의 새 값만 들고, 본문이 바뀌었으면 옛 본문의 해시를 든다(큰 본문을 두 벌 들지 않는다) */
interface ChangedRow {
  rowid: number;
  id: string;
  values: Partial<Record<MemoryColumn, string>>;
  oldContentSha256?: string;
}

/** memory_item 에서 NFC 로 바꾸면 달라지는 행을 찾는다(쓰지 않는다). ids 를 주면 그 행만, 주지 않으면 표 전체 */
function scanLegacyNfdMemoryRows(
  db: Database.Database,
  ids?: readonly string[],
): { changed: ChangedRow[]; columns: Record<MemoryColumn, number> } {
  const columns = Object.fromEntries(MEMORY_COLUMNS.map((c) => [c, 0])) as Record<MemoryColumn, number>;
  const select = `SELECT rowid, id, ${MEMORY_COLUMNS.join(', ')} FROM memory_item`;
  const rows = (ids === undefined
    ? db.prepare(select).iterate()
    : db.prepare(`${select} WHERE id IN (SELECT value FROM json_each(?))`).iterate(JSON.stringify(ids))) as Iterable<
    { rowid: number; id: string } & Record<MemoryColumn, string | null>
  >;

  const changed: ChangedRow[] = [];
  for (const row of rows) {
    const values: Partial<Record<MemoryColumn, string>> = {};
    for (const column of MEMORY_COLUMNS) {
      const value = row[column];
      if (value === null) continue;
      const fixed = nfcStoredText(value, column);
      if (fixed === value) continue;
      values[column] = fixed;
      columns[column] += 1;
    }
    if (Object.keys(values).length === 0) continue;
    const entry: ChangedRow = { rowid: row.rowid, id: row.id, values };
    if (values.content !== undefined && row.content !== null) entry.oldContentSha256 = sha256Hex(row.content);
    changed.push(entry);
  }
  return { changed, columns };
}

/**
 * memory_item 의 NFD 칸을 NFC 로 고쳐 쓴다. ids 를 주면 그 행만, 주지 않으면 표 전체.
 * countPairs 가 거짓이면(가져오기) 같은 글 쌍을 세지 않는다.
 */
export function rewriteLegacyNfdMemoryRows(
  db: Database.Database,
  ids?: readonly string[],
  { countPairs = true }: { countPairs?: boolean } = {},
): LegacyNfdRewriteResult {
  const { changed, columns } = scanLegacyNfdMemoryRows(db, ids);
  if (changed.length === 0) return { rows: 0, columns, sameContentPairs: 0 };

  // 바꾸지 않는 칸은 null 을 넘겨 그대로 둔다(고쳐 쓴 값은 null 이 아니다)
  const update = db.prepare(
    `UPDATE memory_item SET ${MEMORY_COLUMNS.map((c) => `${c} = COALESCE(?, ${c})`).join(', ')} WHERE rowid = ?`,
  );
  // 고쳐 쓴 행과 FTS 의 옛 NFD 칸도 0 으로 쓴다(이 구간만, 연결 기본값은 그대로)
  withSecureDelete(db, () => {
    for (const row of changed) update.run(...MEMORY_COLUMNS.map((c) => row.values[c] ?? null), row.rowid);
    moveSupersedeContentHashes(db, changed);
  });

  return { rows: changed.length, columns, sameContentPairs: countPairs ? countSameContentPairs(db, changed) : 0 };
}

/** 대체 판정 기록이 묶인 본문 해시를 옛 해시와 같을 때만 새 해시로 옮긴다. 「숨김 유지」, 거절 같은 사람 결정이 남는다 */
function moveSupersedeContentHashes(db: Database.Database, changed: readonly ChangedRow[]): void {
  const tables = ['memory_supersede_candidate', 'memory_supersede_event'].filter((name) =>
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
  );
  if (tables.length === 0) return;
  const statements = tables.flatMap((table) => [
    db.prepare(`UPDATE ${table} SET old_content_sha256 = ? WHERE old_memory_id = ? AND old_content_sha256 = ?`),
    db.prepare(`UPDATE ${table} SET new_content_sha256 = ? WHERE new_memory_id = ? AND new_content_sha256 = ?`),
  ]);
  for (const row of changed) {
    if (row.oldContentSha256 === undefined || row.values.content === undefined) continue;
    const next = sha256Hex(row.values.content);
    for (const statement of statements) statement.run(next, row.id, row.oldContentSha256);
  }
}

/**
 * 본문이 바뀐 행과 같은 범위에서 본문이 같아진 살아 있는 다른 행의 쌍을 센다. memory_item 을 한 번만 훑도록
 * 바뀐 행을 임시 표(본문 색인)에 넣고 그 쪽을 안쪽으로 붙인다.
 */
function countSameContentPairs(db: Database.Database, changed: readonly ChangedRow[]): number {
  const rewritten = changed.filter((row) => row.values.content !== undefined);
  if (rewritten.length === 0) return 0;
  db.exec('CREATE TEMP TABLE IF NOT EXISTS nfc_rewritten (id TEXT PRIMARY KEY, content TEXT NOT NULL)');
  db.exec('CREATE INDEX IF NOT EXISTS temp.nfc_rewritten_content ON nfc_rewritten(content)');
  try {
    const insert = db.prepare('INSERT INTO nfc_rewritten (id, content) VALUES (?, ?)');
    for (const row of rewritten) insert.run(row.id, row.values.content);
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
  /**
   * NFC 키가 같은 agent 에 이미 있어(어느 version 이든) 키는 그대로 두고 값만 고친 행의 id. 유일 제약과
   * 「agent, key 의 가장 높은 version 이 현재 값」 규칙 때문에 두 사슬을 합치지 않는다
   */
  keptKeyIds: string[];
}

/** 표마다 고정 SQL. 표와 칸 이름을 글에 끼우지 않는다(scripts/check-sql-injection.ts) */
const KEY_VALUE_TABLES = {
  core_memory: {
    select: 'SELECT core_id AS pk, agent_id, key, value FROM core_memory ORDER BY rowid',
    update: 'UPDATE core_memory SET key = ?, value = ? WHERE core_id = ?',
    values: 'SELECT value FROM core_memory WHERE value IS NOT NULL',
  },
  knowledge_vault: {
    select: 'SELECT vault_id AS pk, agent_id, key, value FROM knowledge_vault ORDER BY version, rowid',
    update: 'UPDATE knowledge_vault SET key = ?, value = ? WHERE vault_id = ?',
    values: 'SELECT value FROM knowledge_vault WHERE value IS NOT NULL',
  },
} as const;

/**
 * core_memory, knowledge_vault 의 key, value 를 NFC 로 고쳐 쓴다. 판정은 (agent_id, NFC 키) 묶음 단위다.
 * 그 묶음을 처음 차지한 원래 키(이미 NFC 인 키가 먼저)만 NFC 키로 바꾸고, 다른 꼴의 키는 그대로 둔다.
 */
export function rewriteLegacyNfdKeyValueRows(
  db: Database.Database,
  table: keyof typeof KEY_VALUE_TABLES,
): KeyValueRewriteResult {
  const sql = KEY_VALUE_TABLES[table];
  const rows = db.prepare(sql.select).all() as Array<{ pk: string; agent_id: string | null; key: string; value: string | null }>;
  const group = (row: { agent_id: string | null }, key: string) => JSON.stringify([row.agent_id, key]);
  const claimedBy = new Map<string, string>();
  for (const row of rows) if (toNfc(row.key) === row.key) claimedBy.set(group(row, row.key), row.key);

  const pending: Array<[key: string, value: string | null, pk: string]> = [];
  const keptKeyIds: string[] = [];
  for (const row of rows) {
    let key = toNfc(row.key);
    if (key !== row.key) {
      const owner = claimedBy.get(group(row, key));
      if (owner === undefined) claimedBy.set(group(row, key), row.key);
      else if (owner !== row.key) {
        key = row.key;
        keptKeyIds.push(row.pk);
      }
    }
    const value = row.value === null ? null : toNfcJsonText(row.value);
    if (key !== row.key || value !== row.value) pending.push([key, value, row.pk]);
  }
  runRewrites(db, sql.update, pending);
  return { rows: pending.length, keptKeyIds };
}

/**
 * memory_item 밖에서 글 칸 하나를 NFC 로 고쳐 쓰는 표. 승격 후보 본문(fingerprint 는 받은 관찰 글에서 다시 계산되는
 * 값이라 그대로 둔다)과, project_id 로 기억과 맞추는 표(기억 쪽과 같은 NFC 값이어야 세션 문맥과 대체 판정이 이어진다).
 */
export const LEGACY_NFD_COLUMN_TARGETS = [
  {
    table: 'agent_memory_promotion_candidate',
    select: 'SELECT id AS pk, content AS value FROM agent_memory_promotion_candidate WHERE content IS NOT NULL',
    update: 'UPDATE agent_memory_promotion_candidate SET content = ? WHERE id = ?',
  },
  {
    table: 'agent_session',
    select: 'SELECT id AS pk, project_id AS value FROM agent_session WHERE project_id IS NOT NULL',
    update: 'UPDATE agent_session SET project_id = ? WHERE id = ?',
  },
  {
    table: 'memory_supersede_candidate',
    select: 'SELECT id AS pk, project_id AS value FROM memory_supersede_candidate WHERE project_id IS NOT NULL',
    update: 'UPDATE memory_supersede_candidate SET project_id = ? WHERE id = ?',
  },
] as const;

type ColumnTarget = (typeof LEGACY_NFD_COLUMN_TARGETS)[number];

/** 한 표의 글 칸 하나를 NFC 로 고쳐 쓴다. 바뀐 행 수 */
export function rewriteLegacyNfdColumn(db: Database.Database, target: ColumnTarget): number {
  const rows = db.prepare(target.select).all() as Array<{ pk: string; value: string }>;
  const pending = rows.filter((row) => toNfc(row.value) !== row.value).map((row) => [toNfc(row.value), row.pk]);
  runRewrites(db, target.update, pending);
  return pending.length;
}

/** 바꿀 행이 있을 때만 secure_delete 구간을 연다. 고칠 행이 없는 DB 에서는 pragma 도 건드리지 않는다 */
function runRewrites(db: Database.Database, sql: string, pending: readonly unknown[][]): void {
  if (pending.length === 0) return;
  const update = db.prepare(sql);
  withSecureDelete(db, () => {
    for (const params of pending) update.run(...params);
  });
}

/** 080 뒤에 NFC 로 바뀌는 값이 남은 표 이름(검증용). 키가 부딪혀 그대로 둔 core, vault 키는 세지 않고 value 만 본다 */
export function tablesWithLegacyNfd(db: Database.Database, tableExists: (name: string) => boolean): string[] {
  const left: string[] = [];
  if (scanLegacyNfdMemoryRows(db).changed.length > 0) left.push('memory_item');
  for (const target of LEGACY_NFD_COLUMN_TARGETS) {
    if (!tableExists(target.table)) continue;
    const rows = db.prepare(target.select).all() as Array<{ value: string }>;
    if (rows.some(({ value }) => toNfc(value) !== value)) left.push(target.table);
  }
  for (const [table, sql] of Object.entries(KEY_VALUE_TABLES)) {
    if (!tableExists(table)) continue;
    const rows = db.prepare(sql.values).all() as Array<{ value: string }>;
    if (rows.some(({ value }) => toNfcJsonText(value) !== value)) left.push(table);
  }
  return left;
}
