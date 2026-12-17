import type Database from 'better-sqlite3';
import { mementoConfig } from '../../../shared/config/index.js';
import type { AugmentationServices } from '../remember/remember-tool-augmentation.js';
import type { TranscriptionRunRecord } from './attachment-transcription-result.js';
import type { TranscriptionWorkerDeps } from './attachment-transcription-worker.js';

export interface AttachmentTranscriptionHandle {
  wake(): void;
  stop(): Promise<void>;
}

export interface TranscriptionBootOptions extends Partial<TranscriptionWorkerDeps> {
  /** 받아쓴 글로 바뀐 기억의 임베딩과 관계를 다시 만드는 서버 서비스 */
  augmentation?: AugmentationServices;
  /** 끝내기마다 job_run 한 줄(끝내는 트랜잭션 안). 도메인은 저장소를 부르지 않아 bootstrap 이 넣는다 */
  recordRun?: (db: Database.Database, run: TranscriptionRunRecord) => void;
}

/**
 * DB 를 연 뒤 프로세스마다 한 번(#1937 단계 4, spec 19.2). 남은 자식, 취소 행, 행 없는 사본 정리는 꺼진 설치에서도 한 번 돈다.
 * 일꾼은 기능이 켜지고 받아쓰기 명령이 기동 검사(19.5)를 지날 때만 띄운다. 정리, 일꾼, 실행기 모듈(fs, /proc, 자식)은 여기서 동적으로만 불러온다.
 */
export async function startAttachmentTranscription(
  db: Database.Database,
  options: TranscriptionBootOptions = {},
): Promise<AttachmentTranscriptionHandle | null> {
  const cleanup = await import('./attachment-transcription-cleanup.js');
  try {
    cleanup.runTranscriptionCleanup(db);
  } catch (error) {
    // fs 오류 문구에는 사본 경로가 들어 코드만 남긴다
    const code = String((error as { code?: unknown })?.code ?? 'unknown');
    process.stderr.write(`[CONFIG WARN] 받아쓰기 정리를 하지 못했습니다(${code}). <DB 폴더>/tmp/stt-spool 의 소유자와 권한(0700)을 확인하십시오.\n`);
  }
  const command = mementoConfig.sttCommand;
  let { runner } = options;
  if (!mementoConfig.attachmentsEnabled || (!runner && !command)) return null;
  if (!runner) {
    const { createSttRunner, isRunnableSttCommand } = await import('./attachment-stt-runner.js');
    if (!isRunnableSttCommand(command!)) {
      // 명령 값은 사용자 이름이 든 경로라 경고에 넣지 않는다
      process.stderr.write('[CONFIG WARN] MEMENTO_STT_COMMAND 의 첫 칸이 없거나, 일반 파일이 아니거나, 실행 권한이 없습니다. 소리 첨부를 받지 않습니다.\n');
      return null;
    }
    runner = createSttRunner({ argv: command!, timeLimitMs: options.timeLimitMs ?? cleanup.defaultTimeLimitMs });
  }
  const { sttConverterOf } = await import('./attachment-stt-converter.js');
  const result = await import('./attachment-transcription-result.js');
  const { TranscriptionWorker } = await import('./attachment-transcription-worker.js');
  const converter = sttConverterOf(command ?? []);
  const { augmentation, recordRun } = options;
  const worker = new TranscriptionWorker(db, {
    timeLimitMs: cleanup.defaultTimeLimitMs,
    writeResult: (on, job, outcome) => {
      const written = result.writeTranscriptionResult(on, job, outcome, converter);
      recordRun?.(on, result.transcriptionRunOf(job, outcome, written, Date.now()));
      return written;
    },
    recordWriteFailure: (on, job, outcome) => {
      const run = result.transcriptionRunOf(job, outcome, false, Date.now());
      // 받아쓰기는 됐는데 저장만 실패한 것은 변환기 탓으로 보이지 않게 코드를 나눈다
      recordRun?.(on, 'error' in outcome ? run : { ...run, details_json: JSON.stringify({ code: 'attachment_write_failed' }) });
    },
    afterResult: augmentation ? (job) => result.augmentTranscribedMemory(db, job.memory_id, augmentation) : undefined,
    ...options,
    runner,
  });
  worker.start();
  return worker;
}
