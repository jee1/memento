import type Database from 'better-sqlite3';

/**
 * 기억 id -> 표시용 시각 글. 시각은 모두 UTC 다.
 * 갱신 시각은 origin_source.timestamp 인데, remember 가 행을 제자리에서 덮어쓸 때마다 다시 써 넣는다.
 * 값은 SQLite 가 다시 포맷하므로 저장된 텍스트가 그대로 출력에 복사되지 않는다.
 */
export function memoryDateLabels(db: Database.Database, ids: readonly string[]): ReadonlyMap<string, string> {
  if (ids.length === 0) return new Map();
  const rows = db
    .prepare(
      `SELECT id,
  strftime('%Y-%m-%d %H:%M', created_at) AS saved,
  strftime('%Y-%m-%d %H:%M', CASE WHEN json_valid(origin_source) THEN
    CASE WHEN json_type(origin_source, '$.timestamp') = 'text' THEN json_extract(origin_source, '$.timestamp') END
  END) AS updated
FROM memory_item WHERE id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(ids)) as Array<{ id: string; saved: string | null; updated: string | null }>;

  const labels = new Map<string, string>();
  for (const row of rows) {
    if (row.saved === null) continue;
    let label = `저장 ${row.saved}Z`;
    if (row.updated !== null && row.updated > row.saved) {
      label += `, 갱신 ${row.updated}Z`;
    }
    labels.set(row.id, label);
  }
  return labels;
}