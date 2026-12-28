/* eslint-disable security/detect-non-literal-fs-filename -- 부모가 정한 변환 전용 폴더의 사본과 모듈 폴더의 언어 자료만 읽고 쓴다. fs 사용은 attachment-fs-boundary.spec.ts 가 허용 파일로 한정한다. */
/**
 * 첨부 변환 자식 프로세스 진입 (#1937 단계 2, spec 6.3).
 * 부모가 `node --permission ... attachment-convert-child.js <job JSON>` 으로 띄운다. 결과는 stdout 에 JSON 한 줄(쪽 글자 읽기는 쪽마다 한 줄 더).
 * 남이 만든 파일을 해석하다 죽거나 멈춰도 서버가 함께 죽지 않게 따로 돈다. 이 파일은 설정이나 DB 를 불러오지 않는다.
 */

import { createHash } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ImageModules, PdfiumModules, PdfModules } from './attachment-module-resolver.js';
import { DESCRIBE_COPY_EDGE, DESCRIBE_COPY_NAME, DESCRIBE_COPY_QUALITY } from './attachment-describe-copy.js';
import {
  cropGrey, DECODE_MAX_PIXELS, doubleGrey, findColumnCuts, greyToPgm, mergeTwoPassLines, pageRenderScale, readSize, toGrey, upscaleFactor, type OcrPage,
} from './attachment-ocr.js';
import { imageCover, isOcrTarget, pickImageLines, pickReadLine, SHORT_LAYER_CHARS, type PageKind, type PdfOps } from './attachment-page-pick.js';

/** 글자 인식으로 읽을 쪽 하나. 그 쪽의 글 층 글은 text 의 [from, at) 이고, 읽은 글은 at 에 들어간다. 글 층 없는 쪽은 from === at */
export interface OcrSlot {
  page: number;
  from: number;
  at: number;
}

export type ChildJob =
  | { kind: 'image'; filePath: string; maxChars: number; modules: ImageModules; langSha256: { kor: string; eng: string }; describeCopy?: true }
  | { kind: 'pdf'; filePath: string; maxChars: number; modules: PdfModules; maxPages: number; ocrSlots?: true }
  | PdfPagesJob;

interface PdfPagesJob {
  kind: 'pdf-pages';
  filePath: string;
  maxChars: number;
  /** 읽을 쪽 번호(1부터, 오름차순) */
  pages: number[];
  /** pages 가운데 글 층이 짧은 쪽. 나머지는 글 층 없는 쪽이다 */
  shortPages: number[];
  modules: ImageModules & PdfiumModules;
  langSha256: { kor: string; eng: string };
}

export type ChildResult =
  | { ok: true; text: string; emptyPages?: number; ocrSlots?: OcrSlot[]; imageDroppedLines?: number }
  | ChildFailureResult;

export type ChildFailureResult =
  | { ok: false; code: 'too_large'; limit: 'pixels' | 'pages' }
  | { ok: false; code: 'storage_full' }
  | { ok: false; code: 'unsupported' | 'failed'; detail: string };

class ChildFailure extends Error {
  constructor(readonly result: ChildFailureResult) {
    super(result.code);
  }
}

const requireAbs = createRequire(import.meta.url);

function readLangData(cwd: string, lang: 'kor' | 'eng', file: string, expected: string): void {
  let bytes: Buffer;
  try {
    bytes = readFileSync(file);
  } catch {
    throw new ChildFailure({ ok: false, code: 'unsupported', detail: `language data missing: ${lang}` });
  }
  if (createHash('sha256').update(bytes).digest('hex') !== expected) {
    throw new ChildFailure({ ok: false, code: 'unsupported', detail: `language data hash mismatch: ${lang}` });
  }
  writeFileSync(join(cwd, `${lang}.traineddata.gz`), bytes, { mode: 0o600 });
}

/** 쓰는 sharp API 만. sharp 는 Memento 의 의존이 아니라 타입도 여기서 좁힌다 */
interface SharpPipeline {
  metadata(): Promise<{ width?: number; height?: number; orientation?: number }>;
  rotate(): SharpPipeline;
  flatten(options: { background: string }): SharpPipeline;
  clone(): SharpPipeline;
  removeAlpha(): SharpPipeline;
  raw(): SharpPipeline;
  extract(region: { left: number; top: number; width: number; height: number }): SharpPipeline;
  resize(options: { width: number; height: number; kernel: 'lanczos3'; fit?: 'fill' | 'inside'; withoutEnlargement?: boolean }): SharpPipeline;
  jpeg(options: { quality: number }): SharpPipeline;
  png(): SharpPipeline;
  toBuffer(): Promise<Buffer>;
  toBuffer(options: { resolveWithObject: true }): Promise<{ data: Buffer; info: { width: number; height: number; channels: number } }>;
}
type Sharp = (
  input: string | Buffer,
  options?: { limitInputPixels?: number; sequentialRead?: boolean; raw?: { width: number; height: number; channels: number } },
) => SharpPipeline;

interface TesseractWorker {
  setParameters(params: Record<string, string>): Promise<unknown>;
  recognize(image: Buffer, options: object, output: object): Promise<{ data: OcrPage }>;
  terminate(): Promise<unknown>;
}

/** 언어 자료가 풀린 cwd 에서 워커 하나를 띄운다 */
function openWorker(tesseractPath: string, langs: string[]): Promise<TesseractWorker> {
  const { createWorker } = requireAbs(tesseractPath) as {
    createWorker(langs: string[], oem: number, options: object): Promise<TesseractWorker>;
  };
  return new Promise((resolve, reject) => {
    // errorHandler 가 없으면 tesseract.js 는 실패마다 잡히지 않는 예외를 던져 자식을 끝낸다. 준비가 끝난 뒤의 실패는 recognize 가 거절로 알린다
    createWorker(langs, 1, { langPath: process.cwd(), cacheMethod: 'none', gzip: true, errorHandler: reject })
      .then(async (worker) => {
        await worker.setParameters({ tessedit_pageseg_mode: '6' });
        return worker;
      })
      .then(resolve, reject);
  });
}

async function recognize(worker: TesseractWorker, image: Buffer): Promise<OcrPage> {
  return (await worker.recognize(image, {}, { text: true, blocks: true })).data;
}

/**
 * 그림 설명 명령에 넘길 그림. 방향을 세운 화소를 다시 그려 촬영 위치 같은 메타데이터가 없다.
 * 부모는 시간 상한에서 이 자식을 SIGKILL 로 끝낸다. 쓰다 만 파일이 사본이 되지 않게 다른 이름으로 다 쓰고 이름을 바꾼 뒤에 알린다
 */
async function writeDescribeCopy(cwd: string, decoded: SharpPipeline): Promise<void> {
  const jpeg = await decoded
    .clone()
    .resize({ width: DESCRIBE_COPY_EDGE, height: DESCRIBE_COPY_EDGE, kernel: 'lanczos3', fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: DESCRIBE_COPY_QUALITY })
    .toBuffer();
  const partial = join(cwd, `${DESCRIBE_COPY_NAME}.part`);
  try {
    writeFileSync(partial, jpeg, { mode: 0o600 });
    renameSync(partial, join(cwd, DESCRIBE_COPY_NAME));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOSPC') throw new ChildFailure({ ok: false, code: 'storage_full' });
    throw error;
  }
  process.stdout.write(`${JSON.stringify({ describeCopy: true })}\n`);
}

async function convertImage(job: Extract<ChildJob, { kind: 'image' }>): Promise<ChildResult> {
  const cwd = process.cwd();
  readLangData(cwd, 'kor', job.modules.langKor, job.langSha256.kor);
  readLangData(cwd, 'eng', job.modules.langEng, job.langSha256.eng);

  const sharp = requireAbs(job.modules.sharp) as Sharp;
  const meta = await sharp(job.filePath).metadata();
  if (!meta.width || !meta.height) throw new ChildFailure({ ok: false, code: 'failed', detail: 'image size unknown' });
  if (meta.width * meta.height > DECODE_MAX_PIXELS) return { ok: false, code: 'too_large', limit: 'pixels' };

  // EXIF 방향 5~8 은 가로세로가 바뀐다. 줄일 크기를 먼저 정해 원래 크기 화소를 한꺼번에 들고 있지 않는다
  const turned = (meta.orientation ?? 1) >= 5;
  const target = readSize(turned ? meta.height : meta.width, turned ? meta.width : meta.height);
  const { data, info } = await sharp(job.filePath, { limitInputPixels: DECODE_MAX_PIXELS, sequentialRead: true })
    .rotate()
    .flatten({ background: '#ffffff' })
    .removeAlpha()
    .resize({ ...target, kernel: 'lanczos3', fit: 'fill' })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  const decoded = sharp(data, { raw: { width, height, channels: info.channels } });
  // 글자 인식보다 먼저 쓴다. 글자 인식이 시간 상한에 걸려도 그림 설명은 남는다 (spec 21.2)
  if (job.describeCopy) await writeDescribeCopy(cwd, decoded);
  const factor = upscaleFactor(width, height);
  const xs = [0, ...findColumnCuts(toGrey(data, width, height, info.channels), width, height), width];

  const crops: Buffer[] = [];
  for (let k = 0; k < xs.length - 1; k++) {
    const left = xs[k]!;
    const cropWidth = xs[k + 1]! - left;
    let crop = decoded.clone().extract({ left, top: 0, width: cropWidth, height });
    if (factor > 1) crop = crop.resize({ width: cropWidth * factor, height: height * factor, kernel: 'lanczos3' });
    crops.push(await crop.png().toBuffer());
  }

  // 두 번 읽기는 워커 하나씩 차례로 돈다. 둘을 함께 띄우면 메모리가 그만큼 더 든다 (spec 6.3)
  const readAll = async (langs: string[]): Promise<OcrPage[]> => {
    const worker = await openWorker(job.modules.tesseract, langs);
    try {
      const pages: OcrPage[] = [];
      for (const png of crops) pages.push(await recognize(worker, png));
      return pages;
    } finally {
      await worker.terminate();
    }
  };
  const korEng = await readAll(['kor', 'eng']);
  const english = await readAll(['eng']);
  const pages = korEng.map((page, k) => mergeTwoPassLines(page, english[k]!));
  // 글자 없는 그림의 잡음을 버린다. 그림 한 장 단위로 보므로 조각을 모두 모아 고른다 (spec 6.2)
  const read = pages.flat();
  const kept = new Set(pickImageLines(read));
  const joined = pages.map((lines) => lines.filter((line) => kept.has(line)).map((line) => line.text).join('\n')).join('\n');
  const text = kept.size === 0 ? '' : joined;
  // 버린 줄은 수만 알린다. 기호뿐인 줄은 잃은 글자가 아니라 세지 않는다 (spec 4.4)
  const imageDroppedLines = read.filter((line) => !kept.has(line) && /[가-힣0-9A-Za-z]/.test(line.text)).length;
  return { ok: true, text: text.slice(0, job.maxChars + 1), ...(imageDroppedLines > 0 ? { imageDroppedLines } : {}) };
}

interface PdfPage {
  view: number[];
  getTextContent(): Promise<{ items: Array<{ str?: string; hasEOL?: boolean }> }>;
  getOperatorList(): Promise<{ fnArray: number[]; argsArray: unknown[] }>;
  cleanup(): boolean;
}

interface PdfDocument {
  numPages: number;
  getPage(n: number): Promise<PdfPage>;
}

/** 글 층이 비었거나, 짧고 그림이 쪽의 MIN_IMAGE_COVER 이상을 덮는 쪽 (spec 20.10) */
async function isPageOcrTarget(page: PdfPage, layer: string, ops: PdfOps): Promise<boolean> {
  const chars = layer.replace(/\s/g, '').length;
  if (chars === 0 || chars > SHORT_LAYER_CHARS) return chars === 0;
  // 연산 목록을 받으면 pdfjs 가 쪽의 그림을 풀어 쪽에 붙여 둔다. 다음 쪽 전에 놓아 준다
  const list = await page.getOperatorList().catch(() => null).finally(() => page.cleanup());
  return list !== null && isOcrTarget(chars, (enough) => imageCover(list, page.view, ops, enough));
}

async function convertPdf(job: Extract<ChildJob, { kind: 'pdf' }>): Promise<ChildResult> {
  const pdfjs = await import(pathToFileURL(job.modules.pdfjs).href) as {
    getDocument(params: object): { promise: Promise<PdfDocument> };
    OPS: PdfOps;
  };
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(readFileSync(job.filePath)),
    isEvalSupported: false,
    useSystemFonts: false,
    // 한국어 CID 글꼴(Adobe-Korea1, UniKS-UCS2-H 등)은 CMap 이 있어야 글이 나온다. Node 에서는 기본값이 없다
    cMapUrl: `${join(job.modules.pdfjsDir, 'cmaps')}/`,
    cMapPacked: true,
    standardFontDataUrl: `${join(job.modules.pdfjsDir, 'standard_fonts')}/`,
    disableFontFace: true,
    // 화소가 해석 상한을 넘는 그림은 풀지 않고 그림 연산에서 뺀다. 글 층이 짧은 쪽의 그림 넓이를 잴 때 큰 그림 하나가 자식을 메모리 부족으로 끝내지 못한다(글 추출에는 쓰지 않는다)
    maxImageSize: DECODE_MAX_PIXELS,
    verbosity: 0,
  }).promise;
  if (doc.numPages > job.maxPages) return { ok: false, code: 'too_large', limit: 'pages' };

  let text = '';
  let emptyPages = 0;
  const ocrSlots: OcrSlot[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const pdfPage = await doc.getPage(n);
    const content = await pdfPage.getTextContent();
    const page = content.items.map((item) => (item.str ?? '') + (item.hasEOL ? '\n' : '')).join('');
    if (!page.trim()) emptyPages++;
    const from = text.length + (n > 1 ? 1 : 0);
    if (text.length <= job.maxChars) text += (n > 1 ? '\n' : '') + page;
    // 그림 넓이는 쪽 글자 읽기를 켠 설치의 짧은 쪽에서만 잰다. 글 층만 읽는 설치는 그림을 풀지 않는다
    if (job.ocrSlots && text.length <= job.maxChars && await isPageOcrTarget(pdfPage, page, pdfjs.OPS)) {
      // 빈칸뿐인 글 층은 글 층 없는 쪽이다. 짧은 쪽으로 세지 않게 구간을 비운다
      ocrSlots.push({ page: n, from: page.trim() ? from : text.length, at: text.length });
    }
  }
  return { ok: true, text: text.slice(0, job.maxChars + 1), emptyPages, ...(job.ocrSlots ? { ocrSlots } : {}) };
}

/** 쓰는 @hyzyla/pdfium API 만 */
interface PdfiumDocument {
  getPage(index: number): {
    getOriginalSize(): { originalWidth: number; originalHeight: number };
    render(options: { scale: number; colorSpace: 'Gray' }): Promise<{ width: number; height: number; data: Uint8Array }>;
    close(): void;
  };
}

/** 쪽을 회색으로 그려 그림과 같은 규칙(영역 나누기, 2배, 두 번 읽기)으로 읽는다. 두 워커가 동시에 읽는다 (spec 20.4). 줄 규칙이 버린 줄 수도 센다 */
async function readPdfPage(doc: PdfiumDocument, pageNumber: number, korEng: TesseractWorker, english: TesseractWorker, kind: PageKind): Promise<{ text: string; dropped: number }> {
  const page = doc.getPage(pageNumber - 1);
  // 그리기 전에 크기를 정한다. 쪽 크기를 부풀린 PDF 가 메모리를 채우지 못한다
  const { originalWidth, originalHeight } = page.getOriginalSize();
  const { width, height, data: grey } = await page
    .render({ scale: pageRenderScale(originalWidth, originalHeight), colorSpace: 'Gray' })
    .finally(() => page.close());
  if (!width || !height) throw new Error('page has no pixels');

  const factor = upscaleFactor(width, height);
  const xs = [0, ...findColumnCuts(grey, width, height), width];
  const texts: string[] = [];
  let dropped = 0;
  for (let k = 0; k < xs.length - 1; k++) {
    const cropWidth = xs[k + 1]! - xs[k]!;
    const crop = cropGrey(grey, width, height, xs[k]!, xs[k + 1]!);
    const pgm = factor > 1 ? greyToPgm(doubleGrey(crop, cropWidth, height), cropWidth * 2, height * 2) : greyToPgm(crop, cropWidth, height);
    const [first, second] = await Promise.all([recognize(korEng, pgm), recognize(english, pgm)]);
    const picked = mergeTwoPassLines(first, second).map((line) => pickReadLine(line, kind));
    dropped += picked.filter((text) => text === null).length;
    texts.push(picked.filter((text): text is string => text !== null).join('\n'));
  }
  return { text: texts.join('\n'), dropped };
}

/** 끝난 쪽마다 `{ page, text, dropped }` 한 줄을 낸다. 읽지 못한 쪽은 줄이 없고, 하나도 못 읽었으면 첫 오류로 실패한다 */
async function convertPdfPages(job: PdfPagesJob): Promise<{ ok: true }> {
  const cwd = process.cwd();
  readLangData(cwd, 'kor', job.modules.langKor, job.langSha256.kor);
  readLangData(cwd, 'eng', job.modules.langEng, job.langSha256.eng);
  const { PDFiumLibrary } = requireAbs(job.modules.pdfium) as {
    PDFiumLibrary: { init(): Promise<{ loadDocument(bytes: Uint8Array): Promise<PdfiumDocument> }> };
  };
  const doc = await (await PDFiumLibrary.init()).loadDocument(readFileSync(job.filePath));
  const [korEng, english] = await Promise.all([
    openWorker(job.modules.tesseract, ['kor', 'eng']),
    openWorker(job.modules.tesseract, ['eng']),
  ]);

  // 본문에 들어가는 글자 수보다 하나 더 읽어 부르는 쪽이 잘렸는지 안다. 다 차면 뒤 쪽은 읽어도 들어가지 않는다
  const short = new Set(job.shortPages);
  let left = job.maxChars + 1;
  let read = 0;
  let firstError: unknown;
  for (const page of job.pages) {
    if (left <= 0) break;
    try {
      const { text: pageText, dropped } = await readPdfPage(doc, page, korEng, english, short.has(page) ? 'short' : 'empty');
      const text = pageText.slice(0, left);
      left -= text.length;
      read++;
      process.stdout.write(`${JSON.stringify({ page, text, dropped })}\n`);
    } catch (error) {
      firstError ??= error;
    }
  }
  if (firstError && read === 0) throw firstError;
  return { ok: true };
}

function convert(job: ChildJob): Promise<ChildResult | { ok: true }> {
  switch (job.kind) {
    case 'image': return convertImage(job);
    case 'pdf': return convertPdf(job);
    case 'pdf-pages': return convertPdfPages(job);
  }
}

async function main(): Promise<void> {
  let result: ChildResult | { ok: true };
  try {
    // 컨테이너가 메모리를 넘으면 서버 대신 이 자식이 죽게 한다. /proc 가 없으면 건너뛴다
    try {
      writeFileSync('/proc/self/oom_score_adj', '1000');
    } catch {
      // macOS 등
    }
    result = await convert(JSON.parse(process.argv[2] ?? '') as ChildJob);
  } catch (error) {
    result = error instanceof ChildFailure
      ? error.result
      : { ok: false, code: 'failed', detail: (error instanceof Error ? error.message : String(error)).slice(0, 500) };
  }
  process.stdout.write(`${JSON.stringify(result)}\n`, () => process.exit(0));
}

void main();
