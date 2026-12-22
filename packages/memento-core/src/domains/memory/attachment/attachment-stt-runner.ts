/**
 * 받아쓰기 명령 실행기(#1937 단계 4, spec 19.5). 띄우고 끝내는 법은 attachment-command-runner.ts 에 있고, 여기는 끝난 모양을 받아쓰기 실패 코드로 옮긴다.
 * 받아쓰기를 켠 설치에서만 boot 가 동적으로 불러온다.
 */
import { logger } from '../../../shared/utils/logger.js';
import { type CommandEnd, startCommand } from './attachment-command-runner.js';
import type { TranscriptionErrorCode } from './attachment-errors.js';
import { sttConverterOf } from './attachment-stt-converter.js';
import type { TranscriptionJobRow } from './attachment-transcription-job.js';
import type { TranscriptionOutcome, TranscriptionRun, TranscriptionRunner } from './attachment-transcription-worker.js';

export { cleanCommandOutput as cleanTranscript, isRunnableCommand as isRunnableSttCommand } from './attachment-command-runner.js';

/** 표준 출력 상한(19.4). 30분 받아쓴 글(약 30KB)의 30배 */
const STT_STDOUT_LIMIT_BYTES = 1024 * 1024;

export interface SttRunnerOptions {
  argv: readonly string[];
  timeLimitMs: (job: TranscriptionJobRow) => number;
  /** 시간 상한의 SIGTERM 뒤 SIGKILL 까지 */
  killGraceMs?: number;
}

function outcomeOf(end: CommandEnd, converter: string): TranscriptionOutcome {
  const fail = (error: TranscriptionErrorCode): TranscriptionOutcome => ({ ok: false, error });
  if (end.kind === 'timeout') return fail('attachment_conversion_timeout');
  if (end.kind === 'signal' && end.signal === 'SIGKILL') {
    // 실행기가 보내지 않은 SIGKILL 은 커널 OOM(oom_score_adj 1000 이라 서버보다 먼저 죽는다)이거나 일꾼의 중단(기억 삭제, 서버 종료)이다
    logger.warn('받아쓰기 명령이 SIGKILL 로 끝났습니다. 기억 삭제나 서버 종료 때가 아니면 메모리 부족입니다. 받아쓰기를 켜면 기계에 8GB 이상 여유가 필요합니다', { code: 'stt_oom' });
  }
  if (end.kind !== 'exit' || end.code !== 0) return fail('attachment_conversion_failed');
  return end.text ? { ok: true, text: end.text, converter } : fail('attachment_conversion_empty');
}

export function createSttRunner(options: SttRunnerOptions): TranscriptionRunner {
  const argv = [...options.argv];
  const converter = sttConverterOf(argv);
  return {
    start(job, { spoolPath, workDir }): TranscriptionRun {
      const { pid, end } = startCommand({
        argv,
        label: '받아쓰기',
        spoolPath,
        workDir,
        timeLimitMs: options.timeLimitMs(job),
        stdoutLimitBytes: STT_STDOUT_LIMIT_BYTES,
        onOverflow: 'fail',
        killGraceMs: options.killGraceMs,
      });
      return { pid, outcome: end.then((e) => outcomeOf(e, converter)) };
    },
  };
}
