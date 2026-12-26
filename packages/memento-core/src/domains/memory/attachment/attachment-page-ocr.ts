/**
 * 스캔형 PDF 의 쪽 글자 읽기 (#1937 단계 5, spec 20.4).
 * 글 층이 없거나 짧은 그림 쪽을 별도 자식이 그려 읽고, 끝난 쪽마다 한 줄씩 받는다. 도중에 끝나도 받은 쪽은 쓴다.
 */

import { fileURLToPath } from 'node:url';
import { toNfc } from '../../../shared/utils/unicode-nfc.js';
import { tidyConvertedText } from './attachment-body.js';
import { childFailureError, isChildFailure, runConvertChild } from './attachment-child-process.js';
import type { OcrSlot } from './attachment-convert-child.js';
import { AttachmentError } from './attachment-errors.js';
import { dropLayerLines } from './attachment-layer-lines.js';
import { LANG_DATA_SHA256, resolveAttachmentModules } from './attachment-module-resolver.js';
import { PAGE_RENDER_DPI } from './attachment-ocr.js';

/** 글이 찬 쪽 12개면 기억 하나의 글자 예산이 찬다. 전체 시간을 잰 범위도 12쪽까지다 (spec 20.6) */
export const PAGE_OCR_MAX_PAGES = 12;
const PAGE_OCR_TIMEOUT_MS = 120_000;
/** tesseract.js 가 worker_threads 를 쓴다. 네이티브 모듈은 부르지 않아 --allow-addons 는 주지 않는다 */
const PAGE_OCR_PERMISSIONS = ['--allow-worker'];

export interface PageOcrInput {
  /** 변환 전용 폴더 안의 사본 */
  filePath: string;
  jobDir: string;
  /** 읽을 쪽 번호(1부터, 오름차순). 앞에서부터 PAGE_OCR_MAX_PAGES 개까지 읽는다 */
  pages: readonly number[];
  /** pages 가운데 글 층이 짧은 쪽 */
  shortPages?: readonly number[];
  maxChars: number;
  modulesDir?: string;
  signal?: AbortSignal;
  /** 시험이 빌드된 자식이나 가짜 자식을 가리킬 때만 */
  childPath?: string;
  /** 시험 전용 */
  timeoutMs?: number;
  /** 시험 전용. false 면 첨부 모듈 폴더만 본다 */
  searchServerModules?: boolean;
}

export interface PageOcrOutput {
  /** 읽은 쪽, 쪽 번호 순서. 글자가 없는 쪽(빈 종이, 사진)도 빈 글로 들어 있다 */
  pages: Array<{ page: number; text: string }>;
  /** 읽어 달라고 했지만 읽지 못한 쪽 */
  missing: number[];
  /** 읽은 쪽들에서 글자 인식 줄 규칙이 버린 줄 수의 합. 글 층과 겹쳐 뺀 줄은 세지 않는다 (spec 20.10) */
  droppedLines: number;
  /** 변환기 문자열의 글자 인식 부분 (spec 20.5) */
  converter: string;
  /** 도중에 끝났으면 그 까닭. 쓸 글이 하나도 없을 때 부르는 쪽이 이 오류로 실패한다 */
  error?: AttachmentError;
}

/** 한 쪽에서 버린 줄 수의 상한. 100dpi 를 두 배로 그린 A4 한 쪽은 많아야 수백 줄이다. 넘으면 뚫린 자식이다 (spec 20.8) */
const MAX_DROPPED_LINES = 10_000;
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= MAX_DROPPED_LINES;

const DEFAULT_CHILD_PATH = fileURLToPath(new URL('./attachment-convert-child.js', import.meta.url));

/**
 * 쪽들을 읽는다. 필요한 패키지가 없거나 판이 다르면 null(부르는 쪽은 글 층만 쓴다).
 * 호출 전체의 중단(signal)만 던지고, 나머지 실패는 받은 쪽과 함께 error 로 돌려준다.
 */
export async function readPdfPages(input: PageOcrInput): Promise<PageOcrOutput | null> {
  const { image, pdfium, readRoots } = resolveAttachmentModules(input.modulesDir, { searchServerModules: input.searchServerModules });
  if (!image || !pdfium) return null;

  const requested = input.pages.slice(0, PAGE_OCR_MAX_PAGES);
  const waiting = new Set(requested);
  const read = new Map<number, string>();
  const dropped = new Map<number, number>();
  let chars = 0;
  /** 남은 줄이 없으면 true */
  const takeLine = (line: Record<string, unknown>): true | undefined => {
    if (line.ok === true) return true;
    if (isChildFailure(line)) throw childFailureError(line);
    const { page, text, dropped: lineDropped = 0 } = line;
    // 고르지 않은 쪽, 같은 쪽 두 번, 상한을 넘는 글, 0 이상 정수가 아닌 버린 줄 수는 뚫린 자식이다. 받은 것도 믿지 않는다 (spec 20.8)
    if (typeof page !== 'number' || typeof text !== 'string' || !isCount(lineDropped) || !waiting.delete(page) || (chars += text.length) > input.maxChars + 1) {
      read.clear();
      dropped.clear();
      throw new AttachmentError('attachment_conversion_failed');
    }
    read.set(page, text);
    dropped.set(page, lineDropped);
    return waiting.size === 0 || undefined;
  };

  let error: AttachmentError | undefined;
  try {
    await runConvertChild({
      childPath: input.childPath ?? DEFAULT_CHILD_PATH,
      job: { kind: 'pdf-pages', filePath: input.filePath, maxChars: input.maxChars, pages: requested, shortPages: requested.filter((page) => input.shortPages?.includes(page)), modules: { ...image, ...pdfium }, langSha256: LANG_DATA_SHA256 },
      jobDir: input.jobDir,
      readRoots,
      extraPermissions: PAGE_OCR_PERMISSIONS,
      timeoutMs: input.timeoutMs ?? PAGE_OCR_TIMEOUT_MS,
      signal: input.signal,
    }, takeLine);
  } catch (cause) {
    if (input.signal?.aborted || !(cause instanceof AttachmentError)) throw cause;
    error = cause;
  }
  return {
    pages: [...read].sort(([a], [b]) => a - b).map(([page, text]) => ({ page, text })),
    missing: input.pages.filter((page) => !read.has(page)),
    droppedLines: [...dropped.values()].reduce((sum, count) => sum + count, 0),
    // r2: 기호 줄과 글 층 겹침 줄을 버린다 (spec 6.2 의 규칙 판, 20.10)
    converter: `ocr:pdfium-${pdfium.pdfiumVersion}@${PAGE_RENDER_DPI}/tesseract.js-${image.tesseractVersion}r2/kor+eng`,
    error,
  };
}

export interface PdfTextLayer {
  text: string;
  converter: string;
  /** 문서 전체의 글 층 없는 쪽 수. 글자 예산 뒤라 자리가 없는 쪽도 센다 */
  emptyPages: number;
  ocrSlots: readonly OcrSlot[];
  /** 글 층 자식이 글자 상한에서 잘라 보냈다 */
  truncated: boolean;
}

export interface FilledPdf {
  text: string;
  converter: string;
  emptyPages: number;
  /** 쪽 글자 읽기를 시도했을 때만. read + missing 은 글 층 없는 쪽 전부와 자리를 받은 글 층이 짧은 쪽의 수다 */
  ocrPages?: { read: number; missing: number };
  /** ocrPages 와 함께만. 읽은 쪽들에서 글자 인식 줄 규칙이 버린 줄 수 */
  ocrDroppedLines?: number;
  /** 글자 상한이나 예산이 차서 글이 잘렸거나 쪽을 읽지 않았다 */
  truncated?: boolean;
  /** 쪽을 다 읽지 못하고 끝난 까닭. 글이 비면 부르는 쪽이 이 오류로 실패한다 */
  error?: AttachmentError;
}

/** 읽을 쪽을 앞에서부터 maxPages 개까지 읽어 그 쪽 자리에 넣는다. 글 층이 짧은 쪽은 글 층 뒤에 줄을 바꿔 보태고, 글 층과 겹치는 줄은 버린다 (spec 20.4, 20.5, 20.10) */
export async function fillOcrSlots(
  layer: PdfTextLayer,
  limits: { maxPages: number; budgetChars: number },
  source: Omit<PageOcrInput, 'pages' | 'shortPages' | 'maxChars'>,
): Promise<FilledPdf> {
  const { ocrSlots, ...unread } = layer;
  /** before 뒤에서 시작하는 쪽이 본문에서 쓸 글자 수. 본문과 같은 셈(NFC, 공백 정리)이고 앞 쪽과 나누는 줄바꿈도 센다. 0 이하면 한 글자도 들어가지 않는다 */
  const roomAfter = (before: string) => limits.budgetChars + 1 - tidyConvertedText(toNfc(`${before}x`)).length;
  /** 글 층이 짧은 쪽은 그 쪽 글 층 뒤에 줄바꿈 하나를 두고 읽은 글이 온다 */
  const sep = (slot: OcrSlot) => (slot.from < slot.at ? '\n' : '');
  // 앞 쪽들의 글로 예산이 찬 자리는 읽어도 본문에 들어가지 않는다
  const chosen = ocrSlots.filter((slot) => roomAfter(layer.text.slice(0, slot.at) + sep(slot)) > 0).slice(0, limits.maxPages);
  if (chosen.length === 0) return { ...unread, truncated: true };
  const maxChars = roomAfter(layer.text.slice(0, chosen[0]!.at) + sep(chosen[0]!));
  const ocr = await readPdfPages({ ...source, pages: chosen.map((slot) => slot.page), shortPages: chosen.filter((slot) => slot.from < slot.at).map((slot) => slot.page), maxChars });
  if (!ocr) return unread;

  const pageTexts = new Map(ocr.pages.map(({ page, text }) => [page, text]));
  let text = '';
  let from = 0;
  let read = 0;
  for (const slot of chosen) {
    text += layer.text.slice(from, slot.at);
    const pageText = pageTexts.get(slot.page);
    // 앞에 읽은 쪽들의 글에 밀려 예산 밖에서 시작하는 쪽은 본문에 한 글자도 없으니 빠진 쪽이다
    if (pageText !== undefined && roomAfter(text + sep(slot)) > 0) read++;
    const added = pageText === undefined ? '' : dropLayerLines(pageText, layer.text.slice(slot.from, slot.at));
    text += added ? sep(slot) + added : '';
    from = slot.at;
  }
  text += layer.text.slice(from);
  if (ocr.error && ocr.pages.length === 0 && !text.trim()) throw ocr.error;

  const targets = layer.emptyPages + ocrSlots.filter((slot) => slot.from < slot.at).length;
  return {
    text,
    converter: read > 0 ? `${layer.converter}+${ocr.converter}` : layer.converter,
    emptyPages: layer.emptyPages,
    ocrPages: { read, missing: targets - read },
    ocrDroppedLines: ocr.droppedLines,
    truncated: layer.truncated || ocr.pages.reduce((sum, page) => sum + page.text.length, 0) > maxChars,
    error: ocr.error,
  };
}
