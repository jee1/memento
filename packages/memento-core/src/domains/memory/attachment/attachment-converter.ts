/**
 * 첨부 변환기 (#1937 단계 2, spec 6).
 * 매직 바이트로 종류를 판별하고, 종류마다 등록된 변환기를 별도 Node 자식 프로세스(권한 모델, 빈 env, 시간 상한)에서 돌린다.
 */

import { fileURLToPath } from 'node:url';
import { childFailureError, INSTALL_HINT, isChildFailure, runConvertChild } from './attachment-child-process.js';
import type { ChildFailureResult, ChildJob, ChildResult, OcrSlot } from './attachment-convert-child.js';
import { AttachmentError } from './attachment-errors.js';
import { LANG_DATA_SHA256, resolveAttachmentModules, type AttachmentModules } from './attachment-module-resolver.js';
import { fillOcrSlots, type FilledPdf } from './attachment-page-ocr.js';

export type AttachmentKind = 'image' | 'pdf';

const PDF_MAX_PAGES = 50;
const MAX_WAITING = 4;

export type ConvertibleMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'application/pdf';

/** 매직 바이트로만 판별한다. 확장자는 믿지 않는다 (spec 6.1) */
export function detectMediaType(head: Uint8Array): ConvertibleMediaType | null {
  const ascii = (from: number, to: number) => String.fromCharCode(...head.subarray(from, to));
  if (head[0] === 0x89 && ascii(1, 8) === 'PNG\r\n\x1a\n') return 'image/png';
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  if (ascii(0, 5) === '%PDF-') return 'application/pdf';
  return null;
}

export function detectAttachmentKind(head: Uint8Array): AttachmentKind | null {
  const mediaType = detectMediaType(head);
  if (!mediaType) return null;
  return mediaType === 'application/pdf' ? 'pdf' : 'image';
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
      converter: `ocr:tesseract.js-${image.tesseractVersion}r2/kor+eng`,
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
  /** 시간 상한을 종류의 기본값보다 줄인다(여러 그림이 호출 전체 상한을 나눠 쓸 때, 시험) */
  timeoutMs?: number;
  /** 쪽 글자 읽기를 켠 설치의 PDF 에만 쓴다 (spec 20). 없으면 글 층만 읽는다 */
  pageOcr?: { maxPages: number; budgetChars: number };
  /** 그림에만 쓴다. 자식이 그림 설명 사본(DESCRIBE_COPY_NAME)을 jobDir 에 먼저 쓴다 (spec 21.3) */
  describeCopy?: boolean;
}

export interface ConvertOutput extends Omit<FilledPdf, 'emptyPages'> { emptyPages?: number; imageDroppedLines?: number }

const DEFAULT_CHILD_PATH = fileURLToPath(new URL('./attachment-convert-child.js', import.meta.url));

/** 자식의 결과 줄이면 그 값, 아니면 undefined. 모양이 다른 줄은 결과로 치지 않는다 (spec 6.3) */
function toChildResult(line: Record<string, unknown>): ChildResult | undefined {
  if (isChildFailure(line)) return line;
  const { ok, text, emptyPages, ocrSlots, imageDroppedLines } = line;
  if (ok !== true || typeof text !== 'string') return undefined;
  if (imageDroppedLines !== undefined) {
    // 그림 결과에만 온다. 쪽 수와 함께 오거나 1 이상의 정수가 아니면 결과로 치지 않는다
    const valid = emptyPages === undefined && Number.isInteger(imageDroppedLines) && (imageDroppedLines as number) > 0;
    return valid ? { ok: true, text, imageDroppedLines: imageDroppedLines as number } : undefined;
  }
  if (emptyPages === undefined) return { ok: true, text };
  if (!Number.isInteger(emptyPages) || (emptyPages as number) < 0) return undefined;
  if (ocrSlots === undefined) return { ok: true, text, emptyPages: emptyPages as number };
  const slots = toOcrSlots(ocrSlots, text.length, emptyPages as number);
  return slots ? { ok: true, text, emptyPages: emptyPages as number, ocrSlots: slots } : undefined;
}

/** 자식이 낸 읽을 쪽 자리. 쪽 번호는 다음 자식의 일로 넘어가므로 문서 안의 오름차순 정수, 자리는 글 안의 겹치지 않는 구간만 받는다. 글 층 없는 쪽 자리는 글 층 없는 쪽 수보다 많을 수 없다 (spec 20.8) */
function toOcrSlots(value: unknown, textLength: number, emptyPages: number): OcrSlot[] | undefined {
  if (!Array.isArray(value) || value.length > PDF_MAX_PAGES) return undefined;
  const slots: OcrSlot[] = [];
  let last: OcrSlot = { page: 0, from: 0, at: 0 };
  for (const item of value as unknown[]) {
    const { page, from, at } = (item ?? {}) as Record<string, unknown>;
    if (!Number.isInteger(page) || !Number.isInteger(from) || !Number.isInteger(at)) return undefined;
    const slot = { page: page as number, from: from as number, at: at as number };
    if (
      slot.page <= last.page || slot.page > PDF_MAX_PAGES
      || slot.from < last.at || slot.at < slot.from || slot.at > textLength
    ) return undefined;
    slots.push(slot);
    last = slot;
  }
  if (slots.filter((slot) => slot.from === slot.at).length > emptyPages) return undefined;
  return slots;
}

function jobFor(job: ChildJob, input: ConvertInput): ChildJob {
  if (job.kind === 'pdf' && input.pageOcr) return { ...job, ocrSlots: true };
  if (job.kind === 'image' && input.describeCopy) return { ...job, describeCopy: true };
  return job;
}

/** 첨부 하나를 글로 바꾼다. 실패는 모두 AttachmentError */
export async function convertAttachment(input: ConvertInput): Promise<ConvertOutput> {
  const entry = CONVERTERS[input.kind];
  const modules = resolveAttachmentModules(input.modulesDir, { searchServerModules: input.searchServerModules });
  const prepared = entry.prepare(modules, input.filePath, input.maxChars);
  if (!prepared) {
    throw new AttachmentError('attachment_type_unsupported', { detail: `첨부 기능에 필요한 패키지가 없거나 판이 다릅니다. ${INSTALL_HINT}` });
  }
  const describeCopy = input.describeCopy === true && prepared.job.kind === 'image';
  let copied = false;
  const result = await runConvertChild({
    childPath: input.childPath ?? DEFAULT_CHILD_PATH,
    job: jobFor(prepared.job, input),
    jobDir: input.jobDir,
    readRoots: modules.readRoots,
    extraPermissions: entry.extraPermissions,
    timeoutMs: Math.min(input.timeoutMs ?? entry.timeoutMs, entry.timeoutMs),
    signal: input.signal,
  }, (line) => {
    if (describeCopy && line.describeCopy === true) {
      copied = true;
      return undefined;
    }
    return toChildResult(line);
  }).catch((error: unknown): ChildResult => {
    // 사본을 쓴 뒤의 시간 상한은 글자 없음으로 본다. 질감이 센 사진은 글자가 없어도 상한을 다 쓴다 (spec 21.2). 호출 전체 상한은 그대로 실패다
    if (copied && !input.signal?.aborted && error instanceof AttachmentError && error.code === 'attachment_conversion_timeout') return { ok: true, text: '' };
    throw error;
  });
  if (describeCopy && result.ok === true && !copied) throw new AttachmentError('attachment_conversion_failed');
  if (result.ok === true) {
    const { text, emptyPages, ocrSlots, imageDroppedLines } = result;
    if (!input.pageOcr || !ocrSlots || (!emptyPages && ocrSlots.length === 0)) {
      return { text, converter: prepared.converter, emptyPages, ...(imageDroppedLines ? { imageDroppedLines } : {}) };
    }
    const { filePath, jobDir, modulesDir, signal, childPath, searchServerModules } = input;
    return fillOcrSlots({ text, converter: prepared.converter, emptyPages: emptyPages ?? 0, ocrSlots, truncated: text.length > input.maxChars }, input.pageOcr, {
      filePath, jobDir, modulesDir, signal, childPath, searchServerModules,
    });
  }
  // server 패키지의 tsconfig(strict 아님)에서도 좁혀지도록 실패 모양을 직접 적는다
  throw childFailureError(result as ChildFailureResult);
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
