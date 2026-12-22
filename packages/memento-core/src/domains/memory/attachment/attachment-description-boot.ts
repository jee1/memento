import type Database from 'better-sqlite3';
import { mementoConfig } from '../../../shared/config/index.js';
import { logger } from '../../../shared/utils/logger.js';
import type { AugmentationServices } from '../remember/remember-tool-augmentation.js';
import type { DescriptionJobRow } from './attachment-description-job.js';
import type { DescriptionOutcome } from './attachment-description-kind.js';
import type { JobRunRecord } from './attachment-job-result.js';
import type { JobWorkerDeps } from './attachment-job-worker.js';

export interface AttachmentDescriptionHandle {
  wake(): void;
  stop(): Promise<void>;
}

export interface DescriptionBootOptions extends Partial<JobWorkerDeps<DescriptionJobRow, DescriptionOutcome>> {
  /** 설명으로 바뀐 기억의 임베딩과 관계를 다시 만드는 서버 서비스 */
  augmentation?: AugmentationServices;
  /** 끝내기마다 job_run 한 줄(끝내는 트랜잭션 안). 도메인은 저장소를 부르지 않아 bootstrap 이 넣는다 */
  recordRun?: (db: Database.Database, run: JobRunRecord) => void;
}

/** 이만큼 잇달아 unclean 으로 끝나면 사진이 아니라 모델이나 서버 설정의 문제로 보고 알린다(spec 21.4) */
const UNCLEAN_STREAK_WARN = 5;

/**
 * DB 를 연 뒤 프로세스마다 한 번(#1937 단계 9, spec 21.1, 21.3). 정리는 꺼진 설치에서도 한 번 돈다.
 * 일꾼은 기능이 켜지고 명령이 기동 검사(19.5)를 지날 때만 띄운다. 정리, 일꾼, 실행기 모듈(fs, /proc, 자식)은 여기서 동적으로만 불러온다.
 */
export async function startAttachmentDescription(
  db: Database.Database,
  options: DescriptionBootOptions = {},
): Promise<AttachmentDescriptionHandle | null> {
  const { descriptionKind, runDescriptionCleanup } = await import('./attachment-description-kind.js');
  try {
    runDescriptionCleanup(db);
  } catch (error) {
    // fs 오류 문구에는 사본 경로가 들어 코드만 남긴다
    const code = String((error as { code?: unknown })?.code ?? 'unknown');
    process.stderr.write(`[CONFIG WARN] 그림 설명 정리를 하지 못했습니다(${code}). ${descriptionKind.spoolLabel} 의 소유자와 권한(0700)을 확인하십시오.\n`);
  }
  const command = mementoConfig.imageDescribeCommand;
  let { runner } = options;
  if (!mementoConfig.attachmentsEnabled || (!runner && !command)) return null;
  if (!runner) {
    const { isRunnableCommand } = await import('./attachment-command-runner.js');
    if (!isRunnableCommand(command!)) {
      // 명령 값은 사용자 이름이 든 경로라 경고에 넣지 않는다
      process.stderr.write('[CONFIG WARN] MEMENTO_IMAGE_DESCRIBE_COMMAND 의 첫 칸이 없거나, 일반 파일이 아니거나, 실행 권한이 없습니다. 그림 설명을 쓰지 않습니다.\n');
      return null;
    }
    const { createDescribeRunner } = await import('./attachment-describe-runner.js');
    runner = createDescribeRunner({ argv: command!, timeLimitMs: options.timeLimitMs ?? descriptionKind.timeLimitMs });
  }
  const { commandTagOf } = await import('./attachment-stt-converter.js');
  const result = await import('./attachment-description-result.js');
  const { augmentMemoryAfterJob, WRITE_FAILED } = await import('./attachment-job-result.js');
  const { AttachmentJobWorker } = await import('./attachment-job-worker.js');
  const describer = commandTagOf(command ?? []);
  const { augmentation, recordRun } = options;
  let uncleanStreak = 0;
  const worker = new AttachmentJobWorker(db, descriptionKind, {
    writeResult: (on, job, outcome) => {
      const written = result.writeDescriptionResult(on, job, outcome, describer);
      recordRun?.(on, result.descriptionRunOf(job, result.descriptionCodeOf(outcome, written), Date.now()));
      uncleanStreak = 'error' in outcome && outcome.error === 'attachment_description_unclean' ? uncleanStreak + 1 : 0;
      if (uncleanStreak === UNCLEAN_STREAK_WARN) {
        logger.warn(`그림 설명 ${UNCLEAN_STREAK_WARN}건이 잇달아 깨끗하지 않은 글로 끝났습니다. MEMENTO_IMAGE_DESCRIBE_COMMAND 의 모델과 서버 설정을 확인하십시오`, { code: 'attachment_description_unclean' });
      }
      return written;
    },
    recordWriteFailure: (on, job, outcome) => {
      recordRun?.(on, result.descriptionRunOf(job, 'error' in outcome ? outcome.error : WRITE_FAILED, Date.now()));
    },
    afterResult: augmentation ? (job) => augmentMemoryAfterJob(db, job.memory_id, augmentation) : undefined,
    ...options,
    runner,
  });
  worker.start();
  return worker;
}
