/**
 * 받아쓰는 중인 기억 고르기 (#1937 단계 4, spec 19.1 규칙 1). 다시 확인됨과 사실 단위 병합이 이 기억을 대상으로 삼으면
 * 받아쓰는 사이 본문과 첨부 기록이 바뀐다. 작업 표가 없는 DB(079 전, 손으로 만든 시험 DB)에서는 고를 것이 없다.
 */
import type Database from 'better-sqlite3';

export function hasTranscriptionJobTable(db: Database.Database): boolean {
  return db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'attachment_transcription_job'`).get() !== undefined;
}

/** ids 가운데 대기, 진행 작업 행이 있는 기억 */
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
