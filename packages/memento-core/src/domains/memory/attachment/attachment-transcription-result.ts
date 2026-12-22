/**
 * 받아쓰기 끝내기의 기억 쓰기(#1937 단계 4, spec 19.1 규칙 5, 19.2). 일꾼의 끝내는 트랜잭션 안에서, 행이 아직 그 일꾼의 running 일 때만 불린다.
 * 본문의 「받아쓰기: 받아쓰는 중」 줄, sha256 이 같은 소리 항목의 상태와 converter, 기억 version 을 함께 바꾼다.
 */
import type Database from 'better-sqlite3';
import { toNfc } from '../../../shared/utils/unicode-nfc.js';
import { buildAudioBlock, lastBlockIndex, type OriginAudioAttachment, renderTranscribedLines, renderTranscriptionFailure, replaceTranscriptionLine } from './attachment-body.js';
import { findJobTarget, jobRunOf, type JobRunRecord, writeJobTarget } from './attachment-job-result.js';
import { deleteJob, type TranscriptionJobRow } from './attachment-transcription-job.js';
import type { TranscriptionOutcome } from './attachment-transcription-worker.js';

const TRANSCRIPTION_JOB_NAME = 'attachment_transcription';
/** 소리 항목을 찾지 못해 본문을 쓰지 않은 끝(job_run 의 실패 코드) */
const TARGET_MISSING = 'transcription_target_missing';

function bodyWith(content: string, sha256: string, replacement: string): string {
  const replaced = replaceTranscriptionLine(content, sha256, replacement);
  if (replaced !== null) return replaced;
  // 그 사이 memory_id 갱신으로 자리 줄이 없어졌다. 소리 덩어리를 끝에 새로 붙인다(호출자 설명은 옛 본문과 함께 사라졌다)
  const block = replaceTranscriptionLine(buildAudioBlock(lastBlockIndex(content) + 1, { sha256 }), sha256, replacement)!;
  return content ? `${content}\n\n${block}` : block;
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
  const sha = db.prepare(`SELECT sha256 FROM attachment_transcription_audio WHERE job_id = ?`).get(job.id) as { sha256: string } | undefined;
  const target = sha && findJobTarget<OriginAudioAttachment>(db, job.memory_id, (a) => a.kind === 'audio' && a.sha256 === sha.sha256);
  if (!target) {
    deleteJob(db, job.id);
    return false;
  }
  // strict 를 끈 tsconfig(apps/experimental-example)도 이 파일을 읽어 boolean 판별 대신 'in' 으로 가른다
  const entry: OriginAudioAttachment = { ...target.entry };
  let replacement: string;
  if ('error' in outcome) {
    Object.assign(entry, { converter: fallbackConverter, transcription: 'failed', transcription_error: outcome.error });
    replacement = renderTranscriptionFailure(outcome.error);
  } else {
    Object.assign(entry, { converter: outcome.converter, transcription: 'done' });
    delete entry.transcription_error;
    replacement = renderTranscribedLines(outcome.converter, toNfc(outcome.text), job.text_budget);
  }
  if (writeJobTarget(db, job.memory_id, target, bodyWith(target.content, entry.sha256, replacement), entry)) return true;
  deleteJob(db, job.id);
  return false;
}

/** processed 는 소리 초. 받아쓴 글과 사본 경로는 넣지 않고 실패 코드만 */
export function transcriptionRunOf(job: TranscriptionJobRow, code: string | null, nowMs: number): JobRunRecord {
  return jobRunOf(TRANSCRIPTION_JOB_NAME, job.started_at, nowMs, Math.round(job.duration_ms / 1000), code);
}

/** 끝난 받아쓰기의 job_run 실패 코드. 성공이면 null */
export function transcriptionCodeOf(outcome: TranscriptionOutcome, written: boolean): string | null {
  if ('error' in outcome) return outcome.error;
  return written ? null : TARGET_MISSING;
}
