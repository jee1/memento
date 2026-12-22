/** 그림 설명 작업 표를 공용 일꾼과 정리에 잇는다(#1937 단계 9, spec 21.3, 21.5). 공용 부분은 attachment-job-worker.ts 와 attachment-job-cleanup.ts */
import type Database from 'better-sqlite3';
import type { DescriptionErrorCode } from './attachment-errors.js';
import {
  claimNextDescriptionJob,
  deleteDescriptionJob,
  DESCRIPTION_MAX_INTERRUPTS,
  type DescriptionJobRow,
  descriptionLease,
  retryDescriptionJob,
} from './attachment-description-job.js';
import { runJobCleanup } from './attachment-job-cleanup.js';
import type { JobKind } from './attachment-job-kind.js';
import { describeSpoolRoot } from './attachment-stt-spool.js';

export type DescriptionOutcome = { ok: true; text: string; describer: string } | { ok: false; error: DescriptionErrorCode };

/** 명령 하나의 시간 상한(spec 21.4). 예시 명령은 540초에 스스로 75 로 끝난다 */
export const DESCRIPTION_TIME_LIMIT_MS = 600_000;

export const descriptionKind: JobKind<DescriptionJobRow, DescriptionOutcome> = {
  label: '그림 설명',
  lease: descriptionLease,
  claim: claimNextDescriptionJob,
  exhausted: (job) => job.interrupts > DESCRIPTION_MAX_INTERRUPTS,
  remove: deleteDescriptionJob,
  complete: deleteDescriptionJob,
  retry: (db, job, outcome, nowMs) => outcome.ok === false && retryDescriptionJob(db, job, outcome.error, nowMs),
  spoolRoot: describeSpoolRoot,
  spoolExt: () => 'jpg',
  spoolLabel: '<DB 폴더>/tmp/describe-spool/<DB 파일 이름>',
  timeLimitMs: () => DESCRIPTION_TIME_LIMIT_MS,
  interrupted: { ok: false, error: 'attachment_description_interrupted' },
  spoolMissing: { ok: false, error: 'attachment_conversion_failed' },
  // 명령 파일이 없거나 실행 권한이 없는 것은 설정 문제라 꺼진 서버처럼 기다린다
  startFailed: { ok: false, error: 'attachment_description_unavailable' },
};

/** 되찾기와 정리. 기동 때, 일꾼이 60초마다, wipe_memory 가 커밋 직후 부른다 */
export function runDescriptionCleanup(db: Database.Database): void {
  runJobCleanup(db, descriptionKind);
}
