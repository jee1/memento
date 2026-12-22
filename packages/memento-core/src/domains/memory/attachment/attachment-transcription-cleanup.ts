/** 받아쓰기 되찾기와 정리(#1937 단계 4, spec 19.2, 19.5). 하는 일은 attachment-job-cleanup.ts */
import type Database from 'better-sqlite3';
import { type JobCleanupOptions, runJobCleanup } from './attachment-job-cleanup.js';
import type { TranscriptionJobRow } from './attachment-transcription-job.js';
import { transcriptionKind } from './attachment-transcription-kind.js';

export { defaultTimeLimitMs } from './attachment-transcription-kind.js';

export function runTranscriptionCleanup(db: Database.Database, opts: JobCleanupOptions<TranscriptionJobRow> = {}): void {
  runJobCleanup(db, transcriptionKind, opts);
}
