/** 받아쓰기 일꾼(#1937 단계 4, spec 19.2). 도는 법은 attachment-job-worker.ts, 받아쓰기만의 것은 attachment-transcription-kind.ts */
import type Database from 'better-sqlite3';
import type { TranscriptionErrorCode } from './attachment-errors.js';
import type { JobRun, JobRunner } from './attachment-job-kind.js';
import { AttachmentJobWorker, type JobWorkerDeps } from './attachment-job-worker.js';
import type { TranscriptionJobRow } from './attachment-transcription-job.js';
import { transcriptionKind } from './attachment-transcription-kind.js';

export { workerWrite } from './attachment-job-cleanup.js';

export type TranscriptionOutcome =
  | { ok: true; text: string; converter: string }
  | { ok: false; error: TranscriptionErrorCode };

export type TranscriptionRun = JobRun<TranscriptionOutcome>;
export type TranscriptionRunner = JobRunner<TranscriptionJobRow, TranscriptionOutcome>;
export type TranscriptionWorkerDeps = JobWorkerDeps<TranscriptionJobRow, TranscriptionOutcome>;

export class TranscriptionWorker extends AttachmentJobWorker<TranscriptionJobRow, TranscriptionOutcome> {
  constructor(db: Database.Database, deps: TranscriptionWorkerDeps) {
    super(db, transcriptionKind, deps);
  }
}
