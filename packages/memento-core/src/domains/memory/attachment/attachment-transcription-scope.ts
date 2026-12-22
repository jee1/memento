/**
 * 받아쓰거나 그림을 설명하는 중인 기억 고르기 (#1937 spec 19.1 규칙 1, 21.2). 다시 확인됨과 사실 단위 병합이 이 기억을 대상으로 삼으면
 * 그 사이 본문과 첨부 기록이 바뀐다. 작업 표가 없는 DB(079, 081 전, 손으로 만든 시험 DB)에서는 고를 것이 없다.
 */
import type Database from 'better-sqlite3';

function hasTable(db: Database.Database, name: string): boolean {
  return db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !== undefined;
}

export const hasTranscriptionJobTable = (db: Database.Database): boolean => hasTable(db, 'attachment_transcription_job');
export const hasDescriptionJobTable = (db: Database.Database): boolean => hasTable(db, 'attachment_description_job');

/** ids 가운데 대기, 진행 받아쓰기 작업 행이 있는 기억 */
export function transcribingMemoryIds(db: Database.Database, ids: readonly string[]): Set<string> {
  if (ids.length === 0 || !hasTranscriptionJobTable(db)) return new Set();
  const rows = db
    .prepare(
      `SELECT DISTINCT memory_id FROM attachment_transcription_job
        WHERE state IN ('queued', 'running') AND memory_id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(ids)) as Array<{ memory_id: string }>;
  return new Set(rows.map((r) => r.memory_id));
}

/** ids 가운데 대기, 진행 그림 설명 작업 행이 있는 기억과 그 행 수 */
export function describingMemoryIds(db: Database.Database, ids: readonly string[]): Map<string, number> {
  if (ids.length === 0 || !hasDescriptionJobTable(db)) return new Map();
  const rows = db
    .prepare(
      `SELECT memory_id, COUNT(*) AS n FROM attachment_description_job
        WHERE state IN ('queued', 'running') AND memory_id IN (SELECT value FROM json_each(?)) GROUP BY memory_id`,
    )
    .all(JSON.stringify(ids)) as Array<{ memory_id: string; n: number }>;
  return new Map(rows.map((r) => [r.memory_id, r.n]));
}
