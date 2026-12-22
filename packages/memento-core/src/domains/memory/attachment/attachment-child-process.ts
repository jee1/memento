/**
 * 첨부 변환 자식을 띄우고 끝내는 자리 (#1937, spec 6.3, 20.4).
 * 자식은 stdout 에 JSON 을 한 줄씩 낸다. 부모는 마지막 결과를 받으면 자식이 스스로 끝나기를 기다리지 않고 SIGKILL 로 끝낸다.
 * 측정 자식 하나가 글을 다 쓰고도 17분 동안 끝나지 않은 일이 있어서다. 기다리면 이미 받은 결과를 시간 상한에 잃는다.
 */

import { spawn } from 'node:child_process';
import { dirname } from 'node:path';
import { logger } from '../../../shared/utils/logger.js';
import type { ChildFailureResult, ChildJob } from './attachment-convert-child.js';
import { AttachmentError, ATTACHMENT_MODULES_INSTALL_COMMAND } from './attachment-errors.js';

export const OUT_OF_MEMORY_DETAIL = '변환 프로세스가 강제로 끝났습니다(대개 메모리 부족). 그림을 줄여 다시 보내거나 운영자가 메모리 한도를 올려야 합니다.';
/** 서버 절대 경로 대신 설정 이름과 docker 빌드 인자로 안내한다 (spec 4.4) */
export const INSTALL_HINT = `이 명령으로 설치하십시오: ${ATTACHMENT_MODULES_INSTALL_COMMAND} (MEMENTO_ATTACHMENT_MODULES_DIR 를 바꿨으면 --prefix 를 그 폴더로. docker 는 --build-arg MEMENTO_ATTACHMENT_MODULES=1 로 이미지를 다시 빌드)`;

export interface ChildRun {
  childPath: string;
  job: ChildJob;
  /** 자식의 cwd 이자 쓰기가 허용된 유일한 폴더 */
  jobDir: string;
  /** 변환 패키지가 든 node_modules 폴더들. 읽기만 허용한다 */
  readRoots: readonly string[];
  extraPermissions: readonly string[];
  timeoutMs: number;
  signal?: AbortSignal;
}

/** 자식 stderr 는 디버그 로그에만, 경로를 지우고 500자로 */
function scrubStderr(text: string): string {
  return text.replace(/(?:\/[^\s/:'"]+)+/g, '<path>').slice(-500);
}

function childArgs(run: ChildRun): string[] {
  return [
    '--permission',
    '--no-warnings',
    ...run.extraPermissions,
    `--allow-fs-read=${dirname(run.childPath)}`,
    ...run.readRoots.map((root) => `--allow-fs-read=${root}`),
    `--allow-fs-read=${run.jobDir}`,
    `--allow-fs-write=${run.jobDir}`,
    '--allow-fs-read=/proc/self/oom_score_adj',
    '--allow-fs-write=/proc/self/oom_score_adj',
    run.childPath,
    JSON.stringify(run.job),
  ];
}

/**
 * 자식을 돌린다. JSON 객체 한 줄마다 onMessage 를 부르고, undefined 가 아닌 값을 돌려주면 그 값이 결과다.
 * onMessage 가 던진 AttachmentError 와 시간 상한, 중단도 자식을 죽이고 그 오류로 끝난다. 먼저 정해진 쪽이 이긴다.
 * 결과는 자식이 사라진 뒤에 돌려준다. 다음 변환이 죽어 가는 자식의 메모리와 겹치지 않는다.
 */
export function runConvertChild<T>(run: ChildRun, onMessage: (message: Record<string, unknown>) => T | undefined): Promise<T> {
  if (run.signal?.aborted) return Promise.reject(new AttachmentError('attachment_conversion_timeout'));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, childArgs(run), {
      cwd: run.jobDir,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: process.env.LANG ?? 'C.UTF-8', TMPDIR: run.jobDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    // JSON 은 제어 문자 하나를 \uXXXX 여섯 자로 적는다
    const stdoutLimit = run.job.maxChars * 6 + 64 * 1024;
    let received = 0;
    let line = '';
    let stderr = '';
    let outcome: { value: T } | { error: AttachmentError } | null = null;
    const finish = (next: NonNullable<typeof outcome>) => {
      if (outcome) return;
      outcome = next;
      child.kill('SIGKILL');
    };
    const fail = (error: AttachmentError) => finish({ error });
    const takeLine = (text: string) => {
      if (outcome) return;
      let message: unknown;
      try {
        message = JSON.parse(text);
      } catch {
        // 변환 패키지가 stdout 에 찍은 글은 건너뛴다
        return;
      }
      if (!message || typeof message !== 'object') return;
      try {
        const value = onMessage(message as Record<string, unknown>);
        if (value !== undefined) finish({ value });
      } catch (error) {
        fail(error instanceof AttachmentError ? error : new AttachmentError('attachment_conversion_failed'));
      }
    };
    const onAbort = () => fail(new AttachmentError('attachment_conversion_timeout'));
    const timer = setTimeout(onAbort, run.timeoutMs);
    run.signal?.addEventListener('abort', onAbort, { once: true });
    if (run.signal?.aborted) onAbort();

    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      received += chunk.length;
      if (received > stdoutLimit) return fail(new AttachmentError('attachment_conversion_failed'));
      const lines = (line + chunk).split('\n');
      line = lines.pop() ?? '';
      lines.forEach(takeLine);
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-4096);
    });
    child.on('error', () => fail(new AttachmentError('attachment_conversion_failed')));
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      run.signal?.removeEventListener('abort', onAbort);
      takeLine(line);
      if (outcome) return 'value' in outcome ? resolve(outcome.value) : reject(outcome.error);
      // 우리가 죽이지 않은 SIGKILL 은 대개 커널 OOM 이다(oom_score_adj 1000 이라 서버보다 먼저 죽는다)
      if (signal === 'SIGKILL') return reject(new AttachmentError('attachment_conversion_failed', { detail: OUT_OF_MEMORY_DETAIL }));
      logger.debug('첨부 변환 자식이 알 수 없는 결과로 끝났다', { exitCode: code, stderr: scrubStderr(stderr) });
      reject(new AttachmentError('attachment_conversion_failed'));
    });
  });
}

/** 자식이 낸 실패 줄의 모양. 자식은 남이 만든 파일을 해석하므로 값이 오류 응답에 실리기 전에 확인한다 (spec 6.3) */
export function isChildFailure(value: Record<string, unknown>): value is ChildFailureResult & Record<string, unknown> {
  if (value.ok !== false) return false;
  if (value.code === 'storage_full') return true;
  if (value.code === 'too_large') return value.limit === 'pixels' || value.limit === 'pages';
  return (value.code === 'unsupported' || value.code === 'failed') && typeof value.detail === 'string';
}

export function childFailureError(failure: ChildFailureResult): AttachmentError {
  if (failure.code === 'too_large') return new AttachmentError('attachment_too_large', { limit: failure.limit });
  if (failure.code === 'storage_full') return new AttachmentError('attachment_storage_full');
  logger.debug('첨부 변환 실패', { code: failure.code, detail: scrubStderr(failure.detail) });
  if (failure.code === 'unsupported') {
    return new AttachmentError('attachment_type_unsupported', { detail: `언어 자료가 없거나 판이 다릅니다. ${INSTALL_HINT}` });
  }
  return new AttachmentError('attachment_conversion_failed');
}
