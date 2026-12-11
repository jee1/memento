/**
 * 받아쓰기 끝내기의 기억 쓰기(#1937 단계 4, spec 19.1 규칙 5, 19.2). 일꾼의 끝내는 트랜잭션 안에서, 행이 아직 그 일꾼의 running 일 때만 불린다.
 * 본문의 「받아쓰기: 받아쓰는 중」 줄, sha256 이 같은 소리 항목의 상태와 converter, 기억 version 을 함께 바꾼다.
 * fs 와 자식 프로세스를 쓰지 않는다. 받아쓴 글과 사본 경로는 job_run 과 로그에 넣지 않는다.
 */
import type Database from 'better-sqlite3';
import { logger } from '../../../shared/utils/logger.js';
import { toNfc } from '../../../shared/utils/unicode-nfc.js';
import { type AugmentationServices, launchAugmentation } from '../remember/remember-tool-augmentation.js';
import { buildAudioBlock, lastBlockIndex, type OriginAudioAttachment, renderTranscribedLines, renderTranscriptionFailure, replaceTranscriptionLine } from './attachment-body.js';
import { deleteJob, type TranscriptionJobRow } from './attachment-transcription-job.js';
import type { TranscriptionOutcome } from './attachment-transcription-worker.js';

export const TRANSCRIPTION_JOB_NAME = 'attachment_transcription';
/** 소리 항목을 찾지 못해 본문을 쓰지 않은 끝(job_run 의 실패 코드) */
const TARGET_MISSING = 'transcription_target_missing';

const WRITE_RESULT_SQL = `UPDATE memory_item SET content = ?, origin_source = ?, version = COALESCE(version, 1) + 1
  WHERE id = ? AND COALESCE(is_deleted, 0) = 0`;

interface MemoryTarget {
  content: string;
  origin: Record<string, unknown>;
  attachments: unknown[];
  audio: OriginAudioAttachment;
}

function isAudioEntry(value: unknown, sha256: string): value is OriginAudioAttachment {
  const entry = value as Partial<OriginAudioAttachment> | null;
  return typeof entry === 'object' && entry !== null && entry.kind === 'audio' && entry.sha256 === sha256;
}

/** 배열 자리로 찾지 않는다. 병합이 새 첨부를 앞에 두어 자리가 밀린다 */
function findTarget(db: Database.Database, job: TranscriptionJobRow): MemoryTarget | null {
  const sha = db.prepare(`SELECT sha256 FROM attachment_transcription_audio WHERE job_id = ?`).get(job.id) as { sha256: string } | undefined;
  const row = db
    .prepare(`SELECT content, origin_source FROM memory_item WHERE id = ? AND COALESCE(is_deleted, 0) = 0`)
    .get(job.memory_id) as { content: string | null; origin_source: string | null } | undefined;
  if (!sha || !row?.origin_source) return null;
  let origin: unknown;
  try {
    origin = JSON.parse(row.origin_source);
  } catch {
    return null;
  }
  const attachments = (origin as { attachments?: unknown })?.attachments;
  if (typeof origin !== 'object' || origin === null || !Array.isArray(attachments)) return null;
  const audio = attachments.find((a) => isAudioEntry(a, sha.sha256));
  if (!audio) return null;
  return { content: row.content ?? '', origin: origin as Record<string, unknown>, attachments, audio };
}

function bodyWith(target: MemoryTarget, replacement: string): string {
  const { sha256 } = target.audio;
  const replaced = replaceTranscriptionLine(target.content, sha256, replacement);
  if (replaced !== null) return replaced;
  // 그 사이 memory_id 갱신으로 자리 줄이 없어졌다. 소리 덩어리를 끝에 새로 붙인다(호출자 설명은 옛 본문과 함께 사라졌다)
  const block = replaceTranscriptionLine(buildAudioBlock(lastBlockIndex(target.content) + 1, { sha256 }), sha256, replacement)!;
  return target.content ? `${target.content}\n\n${block}` : block;
}

/**
 * 끝난 받아쓰기를 기억에 쓴다. 쓰면 true. 그 기억이 없거나 sha256 이 같은 소리 항목이 없으면 본문을 쓰지 않고
 * 작업 행을 지운다(같은 소리 표지로 남기지 않는다). fallbackConverter 는 실패나 끊김처럼 결과에 명령 값이 없을 때 적는다
 */
export function writeTranscriptionResult(
  db: Database.Database,
  job: TranscriptionJobRow,
  outcome: TranscriptionOutcome,
  fallbackConverter: string,
): boolean {
  const target = findTarget(db, job);
  if (!target) {
    deleteJob(db, job.id);
    return false;
  }
  // strict 를 끈 tsconfig(apps/experimental-example)도 이 파일을 읽어 boolean 판별 대신 'in' 으로 가른다
  const entry: OriginAudioAttachment = { ...target.audio };
  let replacement: string;
  if ('error' in outcome) {
    Object.assign(entry, { converter: fallbackConverter, transcription: 'failed', transcription_error: outcome.error });
    replacement = renderTranscriptionFailure(outcome.error);
  } else {
    Object.assign(entry, { converter: outcome.converter, transcription: 'done' });
    delete entry.transcription_error;
    replacement = renderTranscribedLines(outcome.converter, toNfc(outcome.text), job.text_budget);
  }
  const attachments = target.attachments.map((a) => (a === target.audio ? entry : a));
  const changed = db
    .prepare(WRITE_RESULT_SQL)
    .run(bodyWith(target, replacement), JSON.stringify({ ...target.origin, attachments }), job.memory_id).changes;
  if (changed === 0) {
    deleteJob(db, job.id);
    return false;
  }
  return true;
}

/** job_run 한 줄의 값(spec 19.2). 도메인은 저장소를 부르지 않아 bootstrap 이 넣는다 */
export interface TranscriptionRunRecord {
  job_name: typeof TRANSCRIPTION_JOB_NAME;
  trigger: 'schedule';
  started_at: string;
  ended_at: string;
  success: boolean;
  duration_ms: number;
  processed: number;
  error_count: number;
  details_json: string | null;
}

/** processed 는 소리 초. 받아쓴 글과 사본 경로는 넣지 않고 실패 코드만 */
export function transcriptionRunOf(
  job: TranscriptionJobRow,
  outcome: TranscriptionOutcome,
  written: boolean,
  nowMs: number,
): TranscriptionRunRecord {
  const startedMs = Date.parse(job.started_at ?? '');
  const started = Number.isFinite(startedMs) ? startedMs : nowMs;
  const success = outcome.ok && written;
  const code = 'error' in outcome ? outcome.error : written ? null : TARGET_MISSING;
  return {
    job_name: TRANSCRIPTION_JOB_NAME,
    trigger: 'schedule',
    started_at: new Date(started).toISOString(),
    ended_at: new Date(nowMs).toISOString(),
    success,
    duration_ms: Math.max(0, nowMs - started),
    processed: Math.round(job.duration_ms / 1000),
    error_count: success ? 0 : 1,
    details_json: code ? JSON.stringify({ code }) : null,
  };
}

const AUGMENT_LOG = {
  logInfo: (message: string, data?: Record<string, unknown>) => logger.info(message, data),
  logWarning: (message: string, data?: Record<string, unknown>) => logger.warn(message, data),
};

/**
 * 본문을 쓴 끝내기가 커밋된 뒤 remember 와 같은 뒤처리(임베딩, 관계 추출)를 한 번 더 부른다(19.1 규칙 5).
 * 옛 임베딩은 내용 변경 트리거가 이미 지웠다. 여기서 놓치면 embedding_reconciliation 잡이 채운다
 */
export function augmentTranscribedMemory(db: Database.Database, memoryId: string, services: AugmentationServices): void {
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
