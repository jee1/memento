import type Database from 'better-sqlite3';
import { mementoConfig } from '../../../shared/config/index.js';
import type { TranscriptionWorkerDeps } from './attachment-transcription-worker.js';

export interface AttachmentTranscriptionHandle {
  wake(): void;
  stop(): Promise<void>;
}

/**
 * DB 를 연 뒤 프로세스마다 한 번(#1937 단계 4, spec 19.2). 남은 자식, 취소 행, 행 없는 사본 정리는 꺼진 설치에서도 한 번 돈다.
 * 일꾼은 기능이 켜지고 실행기가 있을 때만 띄운다. 정리와 일꾼 모듈(fs, /proc)은 여기서 동적으로만 불러온다.
 */
export async function startAttachmentTranscription(
  db: Database.Database,
  options: Partial<TranscriptionWorkerDeps> = {},
): Promise<AttachmentTranscriptionHandle | null> {
  try {
    const { runTranscriptionCleanup } = await import('./attachment-transcription-cleanup.js');
    runTranscriptionCleanup(db);
  } catch (error) {
    // fs 오류 문구에는 사본 경로가 들어 코드만 남긴다
    const code = String((error as { code?: unknown })?.code ?? 'unknown');
    process.stderr.write(`[CONFIG WARN] 받아쓰기 정리를 하지 못했습니다(${code}). <DB 폴더>/tmp/stt-spool 의 소유자와 권한(0700)을 확인하십시오.\n`);
  }
  const { runner } = options;
  if (!mementoConfig.attachmentsEnabled || !runner) return null;
  const { TranscriptionWorker } = await import('./attachment-transcription-worker.js');
  const worker = new TranscriptionWorker(db, { ...options, runner });
  worker.start();
  return worker;
}
