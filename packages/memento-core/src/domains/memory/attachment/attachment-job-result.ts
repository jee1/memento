/**
 * 첨부 작업의 끝내기가 기억에 쓰는 공용 부분(#1937 spec 19.1 규칙 5, 21.5). 받아쓰기와 그림 설명이 함께 쓴다.
 * fs 와 자식 프로세스를 쓰지 않는다. 결과 글과 사본 경로는 job_run 과 로그에 넣지 않는다.
 */
import type Database from 'better-sqlite3';
import { logger } from '../../../shared/utils/logger.js';
import { type AugmentationServices, launchAugmentation } from '../remember/remember-tool-augmentation.js';

const WRITE_RESULT_SQL = `UPDATE memory_item SET content = ?, origin_source = ?, version = COALESCE(version, 1) + 1
  WHERE id = ? AND COALESCE(is_deleted, 0) = 0`;

export interface JobTarget<Entry> {
  content: string;
  origin: Record<string, unknown>;
  attachments: unknown[];
  entry: Entry;
}

/** 살아 있는 기억에서 이 작업의 첨부 항목을 찾는다. 배열 자리로 찾지 않는다. 병합이 새 첨부를 앞에 두어 자리가 밀린다 */
export function findJobTarget<Entry extends object>(
  db: Database.Database,
  memoryId: string,
  isEntry: (value: Partial<Entry>) => boolean,
): JobTarget<Entry> | null {
  const row = db
    .prepare(`SELECT content, origin_source FROM memory_item WHERE id = ? AND COALESCE(is_deleted, 0) = 0`)
    .get(memoryId) as { content: string | null; origin_source: string | null } | undefined;
  if (!row?.origin_source) return null;
  let origin: unknown;
  try {
    origin = JSON.parse(row.origin_source);
  } catch {
    return null;
  }
  const attachments = (origin as { attachments?: unknown })?.attachments;
  if (typeof origin !== 'object' || origin === null || !Array.isArray(attachments)) return null;
  const entry = attachments.find((a) => typeof a === 'object' && a !== null && isEntry(a as Partial<Entry>)) as Entry | undefined;
  return entry ? { content: row.content ?? '', origin: origin as Record<string, unknown>, attachments, entry } : null;
}

/** 본문, 그 첨부 항목, version 을 함께 바꾼다. 그 사이 지워진 기억이면 false */
export function writeJobTarget<Entry>(
  db: Database.Database,
  memoryId: string,
  target: JobTarget<Entry>,
  content: string,
  entry: Entry,
): boolean {
  const attachments = target.attachments.map((a) => (a === target.entry ? entry : a));
  return db.prepare(WRITE_RESULT_SQL).run(content, JSON.stringify({ ...target.origin, attachments }), memoryId).changes > 0;
}

/** job_run 한 줄의 값(spec 19.2). 도메인은 저장소를 부르지 않아 bootstrap 이 넣는다 */
export interface JobRunRecord {
  job_name: string;
  trigger: 'schedule';
  started_at: string;
  ended_at: string;
  success: boolean;
  duration_ms: number;
  processed: number;
  error_count: number;
  details_json: string | null;
}

export function jobRunOf(jobName: string, startedAt: string | null, nowMs: number, processed: number, code: string | null): JobRunRecord {
  const startedMs = Date.parse(startedAt ?? '');
  const started = Number.isFinite(startedMs) ? startedMs : nowMs;
  return {
    job_name: jobName,
    trigger: 'schedule',
    started_at: new Date(started).toISOString(),
    ended_at: new Date(nowMs).toISOString(),
    success: code === null,
    duration_ms: Math.max(0, nowMs - started),
    processed,
    error_count: code === null ? 0 : 1,
    details_json: code ? JSON.stringify({ code }) : null,
  };
}

/** 명령은 됐는데 저장만 실패한 끝. 명령 탓으로 보이지 않게 코드를 나눈다 */
export const WRITE_FAILED = 'attachment_write_failed';

const AUGMENT_LOG = {
  logInfo: (message: string, data?: Record<string, unknown>) => logger.info(message, data),
  logWarning: (message: string, data?: Record<string, unknown>) => logger.warn(message, data),
};

/**
 * 본문을 쓴 끝내기가 커밋된 뒤 remember 와 같은 뒤처리(임베딩, 관계 추출)를 한 번 더 부른다(19.1 규칙 5).
 * 옛 임베딩은 내용 변경 트리거가 이미 지웠다. 여기서 놓치면 embedding_reconciliation 잡이 채운다
 */
export function augmentMemoryAfterJob(db: Database.Database, memoryId: string, services: AugmentationServices): void {
  const row = db
    .prepare(`SELECT content, type, importance FROM memory_item WHERE id = ? AND COALESCE(is_deleted, 0) = 0`)
    .get(memoryId) as { content: string; type: string; importance: number } | undefined;
  if (!row) return;
  launchAugmentation(
    { dbRef: db, savedMemoryId: memoryId, savedMemoryType: row.type, content: row.content, importance: row.importance },
    services,
    AUGMENT_LOG,
  );
}
