/* eslint-disable security/detect-non-literal-fs-filename -- 부모가 정한 변환 전용 폴더의 사본과 모듈 폴더의 언어 자료만 읽고 쓴다. fs 사용은 attachment-fs-boundary.spec.ts 가 허용 파일로 한정한다. */
/**
 * 첨부 변환 자식 프로세스 진입 (#1937 단계 2, spec 6.3).
 * 부모가 `node --permission ... attachment-convert-child.js <job JSON>` 으로 띄운다. 결과는 stdout 에 JSON 한 줄.
 * 남이 만든 파일을 해석하다 죽거나 멈춰도 서버가 함께 죽지 않게 따로 돈다. 이 파일은 설정이나 DB 를 불러오지 않는다.
 */

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ImageModules, PdfModules } from './attachment-module-resolver.js';
import {
  DECODE_MAX_PIXELS, findColumnCuts, mergeTwoPass, readSize, toGrey, upscaleFactor, type OcrPage,
} from './attachment-ocr.js';

export type ChildJob =
  | { kind: 'image'; filePath: string; maxChars: number; modules: ImageModules; langSha256: { kor: string; eng: string } }
  | { kind: 'pdf'; filePath: string; maxChars: number; modules: PdfModules; maxPages: number };

export type ChildResult =
  | { ok: true; text: string; emptyPages?: number }
  | { ok: false; code: 'too_large'; limit: 'pixels' | 'pages' }
  | { ok: false; code: 'unsupported' | 'failed'; detail: string };

class ChildFailure extends Error {
  constructor(readonly result: Extract<ChildResult, { ok: false }>) {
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
  resize(options: { width: number; height: number; kernel: 'lanczos3'; fit?: 'fill' }): SharpPipeline;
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
  const factor = upscaleFactor(width, height);
  const xs = [0, ...findColumnCuts(toGrey(data, width, height, info.channels), width, height), width];

  const { createWorker } = requireAbs(job.modules.tesseract) as {
    createWorker(langs: string[], oem: number, options: object): Promise<TesseractWorker>;
  };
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
    const worker = await createWorker(langs, 1, { langPath: cwd, cacheMethod: 'none', gzip: true });
    try {
      await worker.setParameters({ tessedit_pageseg_mode: '6' });
      const pages: OcrPage[] = [];
      for (const png of crops) pages.push((await worker.recognize(png, {}, { text: true, blocks: true })).data);
      return pages;
    } finally {
      await worker.terminate();
    }
  };
  const korEng = await readAll(['kor', 'eng']);
  const english = await readAll(['eng']);
  const text = korEng.map((page, k) => mergeTwoPass(page, english[k]!)).join('\n');
  return { ok: true, text: text.slice(0, job.maxChars + 1) };
}

interface PdfDocument {
  numPages: number;
  getPage(n: number): Promise<{ getTextContent(): Promise<{ items: Array<{ str?: string; hasEOL?: boolean }> }> }>;
}

async function convertPdf(job: Extract<ChildJob, { kind: 'pdf' }>): Promise<ChildResult> {
  const pdfjs = await import(pathToFileURL(job.modules.pdfjs).href) as {
    getDocument(params: object): { promise: Promise<PdfDocument> };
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
    verbosity: 0,
  }).promise;
  if (doc.numPages > job.maxPages) return { ok: false, code: 'too_large', limit: 'pages' };

  let text = '';
  let emptyPages = 0;
  for (let n = 1; n <= doc.numPages; n++) {
    const content = await (await doc.getPage(n)).getTextContent();
    const page = content.items.map((item) => (item.str ?? '') + (item.hasEOL ? '\n' : '')).join('');
    if (!page.trim()) emptyPages++;
    if (text.length <= job.maxChars) text += (n > 1 ? '\n' : '') + page;
  }
  return { ok: true, text: text.slice(0, job.maxChars + 1), emptyPages };
}

async function main(): Promise<void> {
  let result: ChildResult;
  try {
    // 컨테이너가 메모리를 넘으면 서버 대신 이 자식이 죽게 한다. /proc 가 없으면 건너뛴다
    try {
      writeFileSync('/proc/self/oom_score_adj', '1000');
    } catch {
      // macOS 등
    }
    const job = JSON.parse(process.argv[2] ?? '') as ChildJob;
    result = job.kind === 'image' ? await convertImage(job) : await convertPdf(job);
  } catch (error) {
    result = error instanceof ChildFailure
      ? error.result
      : { ok: false, code: 'failed', detail: (error instanceof Error ? error.message : String(error)).slice(0, 500) };
  }
  process.stdout.write(`${JSON.stringify(result)}\n`, () => process.exit(0));
}

void main();
