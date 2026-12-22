/**
 * 그림 설명 명령 실행기(#1937 단계 9, spec 21.4). 띄우고 끝내는 법은 attachment-command-runner.ts 에 있고, 여기는 끝 코드를 다음 일로 옮긴다.
 * 그림 설명을 켠 설치에서만 boot 가 동적으로 불러온다.
 */
import { type CommandEnd, startCommand } from './attachment-command-runner.js';
import type { DescriptionJobRow } from './attachment-description-job.js';
import type { DescriptionOutcome } from './attachment-description-kind.js';
import type { DescriptionErrorCode } from './attachment-errors.js';
import type { JobRunner } from './attachment-job-kind.js';
import { commandTagOf } from './attachment-stt-converter.js';

/** 설명은 1,000자에서 자른다. 그보다 넉넉한 이만큼만 읽고 뒤는 버린다 */
const DESCRIBE_STDOUT_LIMIT_BYTES = 64 * 1024;
/** 명령이 「잠시 안 됨」 과 「글이 깨끗하지 않음」 을 알리는 끝 코드. 예시 명령(scripts/describe-image-client.mjs)과 같은 값이다 */
const EXIT_UNAVAILABLE = 75;
const EXIT_UNCLEAN = 65;

export interface DescribeRunnerOptions {
  argv: readonly string[];
  timeLimitMs: (job: DescriptionJobRow) => number;
  /** 시간 상한의 SIGTERM 뒤 SIGKILL 까지 */
  killGraceMs?: number;
}

function outcomeOf(end: CommandEnd, describer: string): DescriptionOutcome {
  const fail = (error: DescriptionErrorCode): DescriptionOutcome => ({ ok: false, error });
  if (end.kind === 'timeout') return fail('attachment_conversion_timeout');
  if (end.kind === 'spawn_error') return fail('attachment_description_unavailable');
  if (end.kind !== 'exit') return fail('attachment_conversion_failed');
  if (end.code === EXIT_UNAVAILABLE) return fail('attachment_description_unavailable');
  if (end.code === EXIT_UNCLEAN) return fail('attachment_description_unclean');
  if (end.code !== 0) return fail('attachment_conversion_failed');
  return end.text ? { ok: true, text: end.text, describer } : fail('attachment_description_unclean');
}

export function createDescribeRunner(options: DescribeRunnerOptions): JobRunner<DescriptionJobRow, DescriptionOutcome> {
  const argv = [...options.argv];
  const describer = commandTagOf(argv);
  return {
    start(job, { spoolPath, workDir }) {
      const { pid, end } = startCommand({
        argv,
        label: '그림 설명',
        spoolPath,
        workDir,
        timeLimitMs: options.timeLimitMs(job),
        stdoutLimitBytes: DESCRIBE_STDOUT_LIMIT_BYTES,
        onOverflow: 'truncate',
        killGraceMs: options.killGraceMs,
      });
      return { pid, outcome: end.then((e) => outcomeOf(e, describer)) };
    },
  };
}
