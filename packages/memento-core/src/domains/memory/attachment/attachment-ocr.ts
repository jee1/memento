/**
 * 그림 글자 인식의 순수 규칙 (#1937 단계 2, spec 6.2).
 * 1단계에서 잰 파이썬 전처리와 두 번 읽기를 그대로 옮겼다. 규칙을 바꾸면 변환기 문자열에 규칙 판을 붙인다(spec 6.2).
 */

import type { ReadLine } from './attachment-page-pick.js';

/** 변환기가 실제로 읽는 화소 상한(3840×2160). 넘는 그림은 줄여 읽는다 (spec 6.1) */
export const READ_MAX_PIXELS = 8_294_400;
/** 해석 상한. 압축 폭탄 막기, 48MP 폰 사진까지 받는다 */
export const DECODE_MAX_PIXELS = 50_000_000;

const UPSCALE_BELOW_WIDTH = 2000;

/** 읽기 상한을 넘으면 비율을 지켜 줄인 크기, 아니면 그대로 */
export function readSize(width: number, height: number): { width: number; height: number } {
  if (width * height <= READ_MAX_PIXELS) return { width, height };
  const k = Math.sqrt(READ_MAX_PIXELS / (width * height));
  return { width: Math.max(1, Math.floor(width * k)), height: Math.max(1, Math.floor(height * k)) };
}
const HANGUL = /[ᄀ-ᇿ㄰-㆏가-힣]/;
const ALNUM = /[0-9A-Za-z]/g;

/** 폭 2,000px 미만이면 2배. 키운 화소가 읽기 상한을 넘으면 키우지 않는다 */
export function upscaleFactor(width: number, height: number): 1 | 2 {
  return width < UPSCALE_BELOW_WIDTH && width * height * 4 <= READ_MAX_PIXELS ? 2 : 1;
}

/** PDF 쪽을 그리는 해상도 (spec 20.3) */
export const PAGE_RENDER_DPI = 100;

/** 쪽 크기(1/72 인치)에서 그리는 배율. 100dpi 이고, 화소가 읽기 상한을 넘으면 넘지 않게 낮춘다 */
export function pageRenderScale(widthPt: number, heightPt: number): number {
  const scale = PAGE_RENDER_DPI / 72;
  return widthPt * heightPt * scale * scale <= READ_MAX_PIXELS
    ? scale
    : Math.sqrt(READ_MAX_PIXELS / (widthPt * heightPt));
}

const clamp = (v: number): number => (v < 0 ? 0 : v > 255 ? 255 : v);

/** 회색 화소를 2배로 키운다. sharp(libvips bicubic)의 확대와 같은 규칙: 홀수 자리는 원본, 짝수 자리는 앞뒤 넷의 (-1, 9, 9, -1)/16 */
export function doubleGrey(src: Uint8Array, width: number, height: number): Uint8Array {
  const doubledWidth = width * 2;
  const out = new Uint8Array(doubledWidth * height * 2);
  for (let y = 0; y < height; y++) {
    const sourceRow = y * width;
    const targetRow = (y * 2 + 1) * doubledWidth;
    for (let x = 0; x < width; x++) {
      const a = src[sourceRow + Math.max(0, x - 2)]!;
      const b = src[sourceRow + Math.max(0, x - 1)]!;
      const c = src[sourceRow + x]!;
      const d = src[sourceRow + Math.min(width - 1, x + 1)]!;
      out[targetRow + x * 2] = clamp((9 * (b + c) - a - d + 8) >> 4);
      out[targetRow + x * 2 + 1] = c;
    }
  }
  for (let y = 0; y < height; y++) {
    const row = (k: number) => (Math.min(height - 1, Math.max(0, k)) * 2 + 1) * doubledWidth;
    const a = row(y - 2);
    const b = row(y - 1);
    const c = row(y);
    const d = row(y + 1);
    const targetRow = y * 2 * doubledWidth;
    for (let x = 0; x < doubledWidth; x++) {
      out[targetRow + x] = clamp((9 * (out[b + x]! + out[c + x]!) - out[a + x]! - out[d + x]! + 8) >> 4);
    }
  }
  return out;
}

/** 회색 화소의 세로 띠 [left, right) */
export function cropGrey(grey: Uint8Array, width: number, height: number, left: number, right: number): Uint8Array {
  if (left === 0 && right === width) return grey;
  const out = new Uint8Array((right - left) * height);
  for (let y = 0; y < height; y++) out.set(grey.subarray(y * width + left, y * width + right), y * (right - left));
  return out;
}

/** 회색 화소를 PGM(P5) 파일 바이트로 만든다. 글자 인식 엔진이 압축 없이 바로 읽는다 */
export function greyToPgm(grey: Uint8Array, width: number, height: number): Buffer {
  return Buffer.concat([Buffer.from(`P5\n${width} ${height}\n255\n`, 'ascii'), grey]);
}

/** PIL convert('L') 과 같은 정수 가중치 */
export function toGrey(pixels: Uint8Array, width: number, height: number, channels: number): Uint8Array {
  const grey = new Uint8Array(width * height);
  for (let i = 0; i < grey.length; i++) {
    const o = i * channels;
    grey[i] = channels >= 3
      ? (pixels[o]! * 19595 + pixels[o + 1]! * 38470 + pixels[o + 2]! * 7471 + 0x8000) >> 16
      : pixels[o]!;
  }
  return grey;
}

function median(values: ArrayLike<number>): number {
  const sorted = Float64Array.from(values).sort();
  const n = sorted.length;
  return n % 2 ? sorted[(n - 1) / 2]! : (sorted[n / 2 - 1]! + sorted[n / 2]!) / 2;
}

function peakToPeak(values: ArrayLike<number>): number {
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < values.length; i++) {
    const v = values[i]!;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  return hi - lo;
}

/**
 * 배경 밝기가 바뀌는 세로 경계(옆 메뉴와 본문)를 찾는다. 위 8% 와 한 가지 색뿐인 줄은 뺀다.
 * 중앙값이 6 이상 바뀌고, 양쪽이 폭의 8%(최소 40px) 이상 평평하며(변화 4 미만), 좌우 3px 에 글자 픽셀이 없을 때만 자른다.
 */
export function findColumnCuts(grey: Uint8Array, width: number, height: number): number[] {
  const rows: Uint8Array[] = [];
  for (let y = Math.floor(height * 0.08); y < height; y++) {
    const row = grey.subarray(y * width, (y + 1) * width);
    if (peakToPeak(row) > 0) rows.push(row);
  }
  if (rows.length === 0) return [];

  const all = new Uint8Array(rows.length * width);
  rows.forEach((row, i) => all.set(row, i * width));
  const inkBelow = median(all) - 60;
  const colMedian = new Float64Array(width);
  const ink = new Int32Array(width);
  const column = new Uint8Array(rows.length);
  for (let x = 0; x < width; x++) {
    let count = 0;
    for (let i = 0; i < rows.length; i++) {
      const v = rows[i]![x]!;
      column[i] = v;
      if (v < inkBelow) count++;
    }
    colMedian[x] = median(column);
    ink[x] = count;
  }

  const cuts: number[] = [];
  const minWidth = Math.max(40, Math.floor(width * 0.08));
  let start = 0;
  for (let x = 1; x < width; x++) {
    if (Math.abs(colMedian[x]! - colMedian[x - 1]!) < 6) continue;
    let inkNear = 0;
    for (let k = Math.max(0, x - 3); k < Math.min(width, x + 3); k++) inkNear += ink[k]!;
    const left = colMedian.subarray(start, x);
    const right = colMedian.subarray(x, Math.min(width, x + minWidth));
    if (
      inkNear === 0 && x - start >= minWidth && right.length >= minWidth
      && peakToPeak(left.subarray(left.length - minWidth)) < 4 && peakToPeak(right) < 4
    ) {
      cuts.push(x);
      start = x;
    }
  }
  return cuts;
}

export interface OcrBox { x0: number; y0: number; x1: number; y1: number }
export interface OcrWord { text: string; bbox: OcrBox; confidence?: number }
/** tesseract.js 의 blocks 출력 중 쓰는 부분 */
export interface OcrPage {
  blocks?: Array<{ paragraphs: Array<{ lines: Array<{ words: OcrWord[]; confidence: number }> }> }> | null;
}

function pageLines(page: OcrPage): Array<{ words: OcrWord[]; confidence: number }> {
  const lines: Array<{ words: OcrWord[]; confidence: number }> = [];
  for (const block of page.blocks ?? []) {
    for (const paragraph of block.paragraphs) {
      for (const line of paragraph.lines) lines.push({ words: line.words, confidence: line.confidence });
    }
  }
  return lines;
}

const alnumCount = (text: string): number => text.match(ALNUM)?.length ?? 0;

/** 한글 없는 영숫자 낱말을 그 상자 안의 영어 전용 낱말로 바꾼다. 받을 조건이 아니면 원래 낱말. 신뢰도는 바꾼 글이면 영어 낱말 평균, 같은 글이면 두 읽기 중 높은 쪽이다 */
function replaceFromEnglish(word: OcrWord, english: OcrWord[]): { text: string; confidence: number | undefined } {
  if (HANGUL.test(word.text) || !/[0-9A-Za-z]/.test(word.text)) return { text: word.text, confidence: word.confidence };
  const box = word.bbox;
  const pad = Math.max(2, (box.y1 - box.y0) * 0.15);
  const hits = english
    .filter(({ bbox: e }) => {
      const cx = (e.x0 + e.x1) / 2;
      const cy = (e.y0 + e.y1) / 2;
      return cx >= box.x0 - pad && cx <= box.x1 + pad && cy >= box.y0 - pad && cy <= box.y1 + pad
        && e.x0 >= box.x0 - pad && e.x1 <= box.x1 + pad;
    })
    .sort((a, b) => a.bbox.x0 - b.bbox.x0);
  const candidate = hits.map((e) => e.text).join(' ');
  const accept = hits.length > 0 && /[A-Za-z]/.test(candidate)
    && alnumCount(candidate) >= alnumCount(word.text) - 1 && candidate !== word.text;
  const text = accept ? candidate : word.text;
  const scores = hits.map((hit) => hit.confidence).filter((score): score is number => score !== undefined);
  if (hits.length === 0 || scores.length < hits.length || !(accept || candidate === word.text)) return { text, confidence: word.confidence };
  const englishMean = scores.reduce((sum, score) => sum + score, 0) / scores.length;
  return { text, confidence: accept ? englishMean : Math.max(englishMean, word.confidence ?? englishMean) };
}

/** kor+eng 결과의 줄 구조에 eng 결과의 영숫자 낱말을 합친다 */
export function mergeTwoPass(korEng: OcrPage, english: OcrPage): string {
  return mergeTwoPassLines(korEng, english).map((line) => line.text).join('\n');
}

/** kor+eng 결과의 줄마다 eng 결과의 영숫자 낱말을 합친 글과 그 줄의 신뢰도 */
export function mergeTwoPassLines(korEng: OcrPage, english: OcrPage): ReadLine[] {
  const englishWords = pageLines(english).flatMap((line) => line.words);
  return pageLines(korEng).map(({ words, confidence }) => {
    const tokens: Array<{ text: string; sum: number; count: number }> = [];
    let prev: OcrBox | null = null;
    for (const word of words) {
      const read = replaceFromEnglish(word, englishWords);
      const height = word.bbox.y1 - word.bbox.y0;
      const last = tokens.at(-1);
      const wordConfidence = read.confidence ?? confidence;
      if (prev === null || last === undefined || word.bbox.x0 - prev.x1 > height * 0.25) tokens.push({ text: read.text, sum: wordConfidence, count: 1 });
      else Object.assign(last, { text: last.text + read.text, sum: last.sum + wordConfidence, count: last.count + 1 });
      prev = word.bbox;
    }
    return {
      text: tokens.map((token) => token.text).join(' '),
      confidence,
      tokens: tokens.map((token) => ({ text: token.text, confidence: token.sum / token.count })),
    };
  });
}
