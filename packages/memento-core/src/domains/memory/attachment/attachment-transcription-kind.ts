/** 받아쓰기 작업 표를 공용 일꾼과 정리에 잇는다(#1937 단계 4, spec 19.2). 공용 부분은 attachment-job-worker.ts 와 attachment-job-cleanup.ts */
import { mementoConfig } from '../../../shared/config/index.js';
import type { JobKind } from './attachment-job-kind.js';
import { resolveSpoolRoot } from './attachment-stt-spool.js';
import {
  claimNextJob,
  deleteJob,
  markJobDone,
  TRANSCRIPTION_MAX_ATTEMPTS,
  type TranscriptionJobRow,
  transcriptionLease,
} from './attachment-transcription-job.js';
import type { TranscriptionOutcome } from './attachment-transcription-worker.js';

/** 시간 상한(spec 19.4): 소리 길이 × MEMENTO_STT_TIME_FACTOR + 120초. 실행기, 되찾기, wipe_memory 가 이 하나를 쓴다 */
export function defaultTimeLimitMs(job: Pick<TranscriptionJobRow, 'duration_ms'>): number {
  return job.duration_ms * mementoConfig.sttTimeFactor + 120_000;
}

const INTERRUPTED: TranscriptionOutcome = { ok: false, error: 'attachment_transcription_interrupted' };

export const transcriptionKind: JobKind<TranscriptionJobRow, TranscriptionOutcome> = {
  label: '받아쓰기',
  lease: transcriptionLease,
  claim: claimNextJob,
  exhausted: (job) => job.attempts > TRANSCRIPTION_MAX_ATTEMPTS,
  remove: deleteJob,
  complete: markJobDone,
  spoolRoot: resolveSpoolRoot,
  spoolExt: (job) => job.spool_ext,
  spoolLabel: '<DB 폴더>/tmp/stt-spool',
  timeLimitMs: defaultTimeLimitMs,
  interrupted: INTERRUPTED,
  spoolMissing: INTERRUPTED,
  startFailed: { ok: false, error: 'attachment_conversion_failed' },
};
