/**
 * 첨부 변환기 (#1937 단계 2, spec 6).
 * 매직 바이트로 종류를 판별하고, 종류마다 등록된 변환기를 별도 Node 자식 프로세스(권한 모델, 빈 env, 시간 상한)에서 돌린다.
 */

import { spawn } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { logger } from '../../../shared/utils/logger.js';
import { AttachmentError, ATTACHMENT_MODULES_INSTALL_COMMAND } from './attachment-errors.js';
import type { ChildJob, ChildResult } from './attachment-convert-child.js';
import { LANG_DATA_SHA256, resolveAttachmentModules, type AttachmentModules } from './attachment-module-resolver.js';

export type AttachmentKind = 'image' | 'pdf';

const PDF_MAX_PAGES = 50;
const MAX_WAITING = 4;
export const OUT_OF_MEMORY_DETAIL = '변환 프로세스가 강제로 끝났습니다(대개 메모리 부족). 그림을 줄여 다시 보내거나 운영자가 메모리 한도를 올려야 합니다.';
/** 서버 절대 경로 대신 설정 이름과 docker 빌드 인자로 안내한다 (spec 4.4) */
const INSTALL_HINT = `이 명령으로 설치하십시오: ${ATTACHMENT_MODULES_INSTALL_COMMAND} (MEMENTO_ATTACHMENT_MODULES_DIR 를 바꿨으면 --prefix 를 그 폴더로. docker 는 --build-arg MEMENTO_ATTACHMENT_MODULES=1 로 이미지를 다시 빌드)`;

/** 매직 바이트로만 판별한다. 확장자는 믿지 않는다 (spec 6.1) */
export function detectAttachmentKind(head: Uint8Array): AttachmentKind | null {
  const ascii = (from: number, to: number) => String.fromCharCode(...head.subarray(from, to));
  if (head[0] === 0x89 && ascii(1, 8) === 'PNG\r\n\x1a\n') return 'image';
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image';
  if (ascii(0, 5) === '%PDF-') return 'pdf';
  return null;
}

interface ConverterEntry {
  /** 변환기 문자열의 앞머리. 개인정보 기본값(spec 6.4, 13)상 단계 2 는 ocr, pdf-text 둘뿐이다 */
  id: 'ocr' | 'pdf-text';
  timeoutMs: number;
  /** tesseract.js 는 worker_threads, sharp 는 네이티브 모듈이라 그림 자식만 이 둘이 필요하다 (spec 6.3) */
  extraPermissions: readonly string[];
  /** 설치되어 있으면 자식 작업과 변환기 문자열, 없으면 null */
  prepare(modules: AttachmentModules, filePath: string, maxChars: number): { job: ChildJob; converter: string } | null;
}

const CONVERTERS: Record<AttachmentKind, ConverterEntry> = {
  image: {
    id: 'ocr',
    timeoutMs: 60_000,
    extraPermissions: ['--allow-worker', '--allow-addons'],
    prepare: ({ image }, filePath, maxChars) => image && {
      job: { kind: 'image', filePath, maxChars, modules: image, langSha256: LANG_DATA_SHA256 },
      converter: `ocr:tesseract.js-${image.tesseractVersion}/kor+eng`,
    },
  },
  pdf: {
    id: 'pdf-text',
    timeoutMs: 120_000,
    extraPermissions: [],
    prepare: ({ pdf }, filePath, maxChars) => pdf && {
      job: { kind: 'pdf', filePath, maxChars, modules: pdf, maxPages: PDF_MAX_PAGES },
      converter: `pdf-text:pdfjs-${pdf.pdfjsVersion}`,
    },
  },
};

/** 등록된 변환기 id. 시험이 이 목록이 정확히 ocr, pdf-text 인지 본다 */
export const ATTACHMENT_CONVERTER_IDS: readonly string[] = Object.values(CONVERTERS).map((entry) => entry.id);

export interface ConvertInput {
  kind: AttachmentKind;
  /** 변환 전용 폴더 안의 사본 */
  filePath: string;
  /** 변환 전용 폴더. 자식의 cwd 이자 쓰기가 허용된 유일한 곳 */
  jobDir: string;
  maxChars: number;
  modulesDir?: string;
  signal?: AbortSignal;
  /** 시험이 빌드된 자식 파일을 가리킬 때만 */
  childPath?: string;
  /** 시험 전용. false 면 첨부 모듈 폴더만 보고 서버 모듈 경로는 찾지 않는다 */
  searchServerModules?: boolean;
}

export interface ConvertOutput {
  text: string;
  converter: string;
  emptyPages?: number;
}

const DEFAULT_CHILD_PATH = fileURLToPath(new URL('./attachment-convert-child.js', import.meta.url));

function isChildResult(value: unknown): value is ChildResult {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  if (v.ok === true) {
    return typeof v.text === 'string'
      && (v.emptyPages === undefined || (Number.isInteger(v.emptyPages) && (v.emptyPages as number) >= 0));
  }
  if (v.ok !== false) return false;
  if (v.code === 'too_large') return v.limit === 'pixels' || v.limit === 'pages';
  return (v.code === 'unsupported' || v.code === 'failed') && typeof v.detail === 'string';
}

/** 자식 stderr 는 디버그 로그에만, 경로를 지우고 500자로 */
function scrubStderr(text: string): string {
  return text.replace(/(?:\/[^\s/:'"]+)+/g, '<path>').slice(-500);
}

function childArgs(entry: ConverterEntry, input: ConvertInput, childPath: string, readRoots: string[]): string[] {
  return [
    '--permission',
    '--no-warnings',
    ...entry.extraPermissions,
    `--allow-fs-read=${dirname(childPath)}`,
    ...readRoots.map((root) => `--allow-fs-read=${root}`),
    `--allow-fs-read=${input.jobDir}`,
    `--allow-fs-write=${input.jobDir}`,
    '--allow-fs-read=/proc/self/oom_score_adj',
    '--allow-fs-write=/proc/self/oom_score_adj',
    childPath,
  ];
}

function runChild(args: string[], job: ChildJob, input: ConvertInput, timeoutMs: number): Promise<ChildResult> {
  if (input.signal?.aborted) return Promise.reject(new AttachmentError('attachment_conversion_timeout'));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...args, JSON.stringify(job)], {
      cwd: input.jobDir,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: process.env.LANG ?? 'C.UTF-8', TMPDIR: input.jobDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    // JSON 은 제어 문자 하나를 \uXXXX 여섯 자로 적는다
    const stdoutLimit = input.maxChars * 6 + 64 * 1024;
    let stdout = '';
    let stderr = '';
    let failure: AttachmentError | null = null;
    const stop = (error: AttachmentError) => {
      failure ??= error;
      child.kill('SIGKILL');
    };
    const timer = setTimeout(() => stop(new AttachmentError('attachment_conversion_timeout')), timeoutMs);
    const onAbort = () => stop(new AttachmentError('attachment_conversion_timeout'));
    input.signal?.addEventListener('abort', onAbort, { once: true });
    if (input.signal?.aborted) onAbort();

    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
      if (stdout.length > stdoutLimit) stop(new AttachmentError('attachment_conversion_failed'));
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-4096);
    });
    child.on('error', () => stop(new AttachmentError('attachment_conversion_failed')));
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      input.signal?.removeEventListener('abort', onAbort);
      if (failure) return reject(failure);
      // 우리가 죽이지 않은 SIGKILL 은 대개 커널 OOM 이다(oom_score_adj 1000 이라 서버보다 먼저 죽는다)
      if (signal === 'SIGKILL') return reject(new AttachmentError('attachment_conversion_failed', { detail: OUT_OF_MEMORY_DETAIL }));
      let parsed: unknown;
      try {
        parsed = JSON.parse(stdout.trim().split('\n').pop() ?? '');
      } catch {
        parsed = undefined;
      }
      // 자식은 남이 만든 파일을 해석한다. 뚫린 자식이 정한 값이 오류 응답에 실리지 않게 모양을 확인한다 (spec 6.3)
      if (isChildResult(parsed)) return resolve(parsed);
      logger.debug('첨부 변환 자식이 알 수 없는 결과로 끝났다', { exitCode: code, stderr: scrubStderr(stderr) });
      reject(new AttachmentError('attachment_conversion_failed'));
    });
  });
}

/** 첨부 하나를 글로 바꾼다. 실패는 모두 AttachmentError */
export async function convertAttachment(input: ConvertInput): Promise<ConvertOutput> {
  const entry = CONVERTERS[input.kind];
  const modules = resolveAttachmentModules(input.modulesDir, { searchServerModules: input.searchServerModules });
  const prepared = entry.prepare(modules, input.filePath, input.maxChars);
  if (!prepared) {
    throw new AttachmentError('attachment_type_unsupported', { detail: `첨부 기능에 필요한 패키지가 없거나 판이 다릅니다. ${INSTALL_HINT}` });
  }
  const childPath = input.childPath ?? DEFAULT_CHILD_PATH;
  const result = await runChild(childArgs(entry, input, childPath, modules.readRoots), prepared.job, input, entry.timeoutMs);
  if (result.ok === true) return { text: result.text, converter: prepared.converter, emptyPages: result.emptyPages };
  // server 패키지의 tsconfig(strict 아님)에서도 좁혀지도록 실패 모양을 직접 적는다
  const failure = result as Extract<ChildResult, { ok: false }>;
  if (failure.code === 'too_large') throw new AttachmentError('attachment_too_large', { limit: failure.limit });
  logger.debug('첨부 변환 실패', { code: failure.code, detail: scrubStderr(failure.detail) });
  if (failure.code === 'unsupported') {
    throw new AttachmentError('attachment_type_unsupported', { detail: `언어 자료가 없거나 판이 다릅니다. ${INSTALL_HINT}` });
  }
  throw new AttachmentError('attachment_conversion_failed');
}

/**
 * 변환은 한 번에 하나(spec 4.3, 6.3). 기다리는 호출이 넷을 넘으면 attachment_busy.
 * ponytail: 프로세스 안 뮤텍스 하나. 서버 여러 개가 같은 기계에서 돌면 각자 하나씩 돈다.
 */
let tail: Promise<unknown> = Promise.resolve();
/** 도는 것 하나와 기다리는 것들 */
let inFlight = 0;

export async function withConversionSlot<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (inFlight > MAX_WAITING) throw new AttachmentError('attachment_busy');
  inFlight++;
  const previous = tail;
  let release!: () => void;
  tail = new Promise<void>((done) => { release = done; });
  try {
    // 기다리다 호출 상한(대기 포함 300초, spec 4.3)이 지나면 차례를 기다리지 않고 빠진다. 뒤 호출은 앞 차례가 끝나야 돈다
    await waitOrAbort(previous, signal);
    if (signal?.aborted) throw new AttachmentError('attachment_conversion_timeout');
    return await task();
  } finally {
    inFlight--;
    previous.then(release, release);
  }
}

function waitOrAbort(previous: Promise<unknown>, signal?: AbortSignal): Promise<unknown> {
  if (!signal) return previous;
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(undefined);
    signal.addEventListener('abort', () => resolve(undefined), { once: true });
    void previous.then(resolve, resolve);
  });
}
