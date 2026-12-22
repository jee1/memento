/**
 * 그림 설명 끝내기의 기억 쓰기(#1937 단계 9, spec 21.5). 일꾼의 끝내는 트랜잭션 안에서, 행이 아직 그 일꾼의 running 일 때만 불린다.
 * 본문의 「그림 설명: 쓰는 중」 줄, describe_job 이 이 작업인 그림 항목, 기억 version 을 함께 바꾼다.
 */
import type Database from 'better-sqlite3';
import { toNfc } from '../../../shared/utils/unicode-nfc.js';
import { buildDescribedImageBlock, lastBlockIndex, type OriginAttachment, renderDescribedLines, renderDescriptionFailure, replaceDescriptionLine } from './attachment-body.js';
import type { DescriptionJobRow } from './attachment-description-job.js';
import type { DescriptionOutcome } from './attachment-description-kind.js';
import { findJobTarget, jobRunOf, type JobRunRecord, writeJobTarget } from './attachment-job-result.js';

const DESCRIPTION_JOB_NAME = 'attachment_description';
/** 그림 항목을 찾지 못해 본문을 쓰지 않은 끝(job_run 의 실패 코드) */
const TARGET_MISSING = 'description_target_missing';

function bodyWith(content: string, sha256: string, replacement: string): string {
  const replaced = replaceDescriptionLine(content, sha256, replacement);
  if (replaced !== null) return replaced;
  // 그 사이 memory_id 갱신으로 자리 줄이 없어졌다. 그림 덩어리를 끝에 새로 붙인다
  const block = replaceDescriptionLine(buildDescribedImageBlock(lastBlockIndex(content) + 1, sha256), sha256, replacement)!;
  return content ? `${content}\n\n${block}` : block;
}

/** 끝난 설명을 기억에 쓴다. 쓰면 true. 행은 일꾼이 지운다. fallbackDescriber 는 실패처럼 결과에 명령 표시가 없을 때 적는다 */
export function writeDescriptionResult(
  db: Database.Database,
  job: DescriptionJobRow,
  outcome: DescriptionOutcome,
  fallbackDescriber: string,
): boolean {
  const target = findJobTarget<OriginAttachment>(db, job.memory_id, (a) => a.kind === 'image' && a.describe_job === job.id);
  if (!target) return false;
  const entry: OriginAttachment = { ...target.entry };
  let replacement: string;
  if ('error' in outcome) {
    Object.assign(entry, { described: 'failed', describer: fallbackDescriber, describe_error: outcome.error });
    replacement = renderDescriptionFailure(outcome.error);
  } else {
    Object.assign(entry, { described: 'done', describer: outcome.describer });
    delete entry.describe_error;
    replacement = renderDescribedLines(outcome.describer, toNfc(outcome.text));
  }
  return writeJobTarget(db, job.memory_id, target, bodyWith(target.content, entry.sha256, replacement), entry);
}

/** 설명 글, 사본 경로, 주소는 넣지 않고 실패 코드만 */
export function descriptionRunOf(job: DescriptionJobRow, code: string | null, nowMs: number): JobRunRecord {
  return jobRunOf(DESCRIPTION_JOB_NAME, job.started_at, nowMs, 1, code);
}

/** 끝난 설명의 job_run 실패 코드. 성공이면 null */
export function descriptionCodeOf(outcome: DescriptionOutcome, written: boolean): string | null {
  if ('error' in outcome) return outcome.error;
  return written ? null : TARGET_MISSING;
}
