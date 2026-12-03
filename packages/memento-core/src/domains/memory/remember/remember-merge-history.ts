import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { findMemoryItemRowById } from '../repositories/memory-item-repository.js';

export interface MergeHistoryInput {
  memoryId: string;
  /** 덮어쓴 새 본문. 본문 대신 해시만 이력에 둔다(새 본문은 행에 있다) */
  replacedByContent: string;
  factContainment: number;
  wordContainment: number;
}

const sha256Hex = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * 자동 병합이 덮어쓰는 옛 행을 남긴다. 호출한 트랜잭션 안에서 덮어쓰기 직전의 행을 읽어 쓰므로,
 * 판정 뒤에 다른 쓰기가 끼어도 이력에는 실제로 덮인 글이 남는다 (#1923).
 * 본문 말고 덮이는 칸(출처, 공개 범위, record 같은 것)은 row_snapshot 에 JSON 으로 둔다.
 */
export function insertMergeHistory(db: Database.Database, input: MergeHistoryInput): void {
  const row = findMemoryItemRowById(db, input.memoryId);
  if (!row) return;
  const { content, ...rest } = row;
  const text = String(content ?? '');
  db.prepare(
    `INSERT INTO memory_content_history (
       id, memory_id, reason, content, content_sha256, tags, importance, num_times,
       replaced_by_content_sha256, fact_containment, word_containment, row_snapshot
     ) VALUES (?, ?, 'near_duplicate_merge', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    `mch_${randomUUID()}`,
    input.memoryId,
    text,
    sha256Hex(text),
    (rest.tags as string | null) ?? null,
    (rest.importance as number | null) ?? null,
    (rest.num_times as number | null) ?? null,
    sha256Hex(input.replacedByContent),
    input.factContainment,
    input.wordContainment,
    JSON.stringify(rest),
  );
}

/** 이력 표가 없으면(마이그레이션 전) 덮어쓰지 않는다. 옛 본문을 남길 수 없는 병합은 하지 않는다 */
export function canRecordMergeHistory(db: Database.Database): boolean {
  return db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_content_history'`).get() !== undefined;
}
