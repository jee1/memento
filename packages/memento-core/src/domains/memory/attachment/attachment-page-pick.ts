/** PDF 쪽과 그림 첨부의 글자 읽기 순수 규칙: 읽을 쪽 고르기, 읽은 줄 거르기 (#2130, spec 20.10, 6.2) */

/** 빈칸을 뺀 글 층 글자가 이 수 이하인 쪽만 「글 층이 짧은 쪽」이다 */
export const SHORT_LAYER_CHARS = 50;
/** 그림이 쪽 넓이의 이 비율 이상을 덮어야 읽는다 */
const MIN_IMAGE_COVER = 0.05;

/** pdfjs 의 OPS 표 가운데 쓰는 것. 값은 pdfjs 가 주는 숫자 */
export interface PdfOps {
  save: number; restore: number; transform: number;
  paintFormXObjectBegin: number; paintFormXObjectEnd: number;
  paintImageXObject: number; paintInlineImageXObject: number; paintImageMaskXObject: number;
  paintImageXObjectRepeat: number; paintInlineImageXObjectGroup: number; paintSolidColorImageMask: number;
  paintImageMaskXObjectGroup: number; paintImageMaskXObjectRepeat: number;
}
export interface OperatorList { fnArray: ArrayLike<number>; argsArray: ArrayLike<unknown> }

/** 쪽을 나누는 격자 한 변의 칸 수 */
const GRID = 64;
/** 숫자 여섯 개로 된 행렬(배열이나 Float32Array 같은 형식 배열). 아니면 null */
function matrixOf(args: unknown): number[] | null {
  const list = ArrayBuffer.isView(args) && !(args instanceof DataView) ? Array.from(args as unknown as ArrayLike<number>) : args;
  if (!Array.isArray(list) || list.length < 6) return null;
  const head = list.slice(0, 6);
  return head.every((v) => typeof v === 'number' && Number.isFinite(v)) ? head : null;
}
/** ctm = ctm × m (PDF 의 cm 과 같다) */
function mul(m: number[], n: number[]): number[] {
  return [
    m[0]! * n[0]! + m[2]! * n[1]!, m[1]! * n[0]! + m[3]! * n[1]!,
    m[0]! * n[2]! + m[2]! * n[3]!, m[1]! * n[2]! + m[3]! * n[3]!,
    m[0]! * n[4]! + m[2]! * n[5]! + m[4]!, m[1]! * n[4]! + m[3]! * n[5]! + m[5]!,
  ];
}

/** [x0, y0, x1, y1, ...] 꼴(배열이나 형식 배열)을 [x, y] 쌍으로 */
function pairs(value: unknown): Array<[number, number]> {
  const list = ArrayBuffer.isView(value) && !(value instanceof DataView) ? Array.from(value as unknown as ArrayLike<number>) : value;
  if (!Array.isArray(list)) return [];
  const out: Array<[number, number]> = [];
  for (let i = 0; i + 1 < list.length; i += 2) {
    const [x, y] = [list[i], list[i + 1]];
    if (typeof x === 'number' && typeof y === 'number') out.push([x, y]);
  }
  return out;
}

/** 그림 연산 하나가 그리는 그림마다, 현재 행렬에 곱할 행렬. 그림 연산이 아니면 빈 목록 */
function imagePlaces(fn: number, args: unknown, codes: PdfOps): number[][] {
  const list = Array.isArray(args) ? args : [];
  if (fn === codes.paintImageXObject || fn === codes.paintInlineImageXObject || fn === codes.paintImageMaskXObject || fn === codes.paintSolidColorImageMask) {
    return [[1, 0, 0, 1, 0, 0]];
  }
  if (fn === codes.paintImageXObjectRepeat) {
    // pdfjs 가 같은 그림 여럿을 묶은 연산: [objId, scaleX, scaleY, positions(x, y 차례)]
    const [, sx, sy, positions] = list;
    if (typeof sx !== 'number' || typeof sy !== 'number') return [];
    return pairs(positions).map(([x, y]) => [sx, 0, 0, sy, x, y]);
  }
  if (fn === codes.paintImageMaskXObjectRepeat) {
    // [img, a, b, c, d, positions]
    const [, a, b, c, d, positions] = list;
    if (typeof a !== 'number' || typeof b !== 'number' || typeof c !== 'number' || typeof d !== 'number') return [];
    return pairs(positions).map(([x, y]) => [a, b, c, d, x, y]);
  }
  if (fn === codes.paintInlineImageXObjectGroup || fn === codes.paintImageMaskXObjectGroup) {
    // 작은 그림 여럿을 묶은 연산. 그림마다 transform 을 가진다: inline 은 [img, map], mask 는 [images]
    const items: unknown = fn === codes.paintInlineImageXObjectGroup ? list[1] : list[0];
    return (Array.isArray(items) ? items : []).flatMap((item: unknown) => {
      const m = matrixOf((item as { transform?: unknown } | null)?.transform);
      return m ? [m] : [];
    });
  }
  return [];
}

/** 쪽(view = [x0, y0, x1, y1], PDF 단위) 넓이 가운데 그림이 덮는 비율(0~1). enough 에 닿으면 남은 연산을 보지 않고 그때 값을 돌려준다(연산이 많은 쪽에서 시간을 아낀다) */
export function imageCover(ops: OperatorList, view: readonly number[], codes: PdfOps, enough = Infinity): number {
  const width = view[2]! - view[0]!;
  const height = view[3]! - view[1]!;
  if (width <= 0 || height <= 0) return 0;
  let ctm = [1, 0, 0, 1, 0, 0];
  const stack: number[][] = [];
  const cells = new Set<number>();
  const paint = (m: number[]) => {
    const xs: number[] = [];
    const ys: number[] = [];
    for (const [x, y] of [[0, 0], [1, 0], [0, 1], [1, 1]] as const) {
      xs.push(m[0]! * x + m[2]! * y + m[4]!);
      ys.push(m[1]! * x + m[3]! * y + m[5]!);
    }
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    const c0 = Math.max(0, Math.min(GRID, Math.floor(((minX - view[0]!) / width) * GRID)));
    const c1 = Math.max(0, Math.min(GRID, Math.ceil(((maxX - view[0]!) / width) * GRID)));
    const r0 = Math.max(0, Math.min(GRID, Math.floor(((minY - view[1]!) / height) * GRID)));
    const r1 = Math.max(0, Math.min(GRID, Math.ceil(((maxY - view[1]!) / height) * GRID)));
    for (let row = r0; row < r1; row++) {
      for (let col = c0; col < c1; col++) cells.add(row * GRID + col);
    }
  };
  for (let i = 0; i < ops.fnArray.length; i++) {
    if (cells.size >= enough * GRID * GRID) break;
    const fn = ops.fnArray[i]!;
    const args = ops.argsArray[i];
    if (fn === codes.save) {
      stack.push(ctm);
    } else if (fn === codes.restore) {
      const saved = stack.pop();
      if (saved) ctm = saved;
    } else if (fn === codes.transform) {
      const m = matrixOf(args);
      if (m) ctm = mul(ctm, m);
    } else if (fn === codes.paintFormXObjectBegin) {
      stack.push(ctm);
      const m = matrixOf(Array.isArray(args) ? args[0] : null);
      if (m) ctm = mul(ctm, m);
    } else if (fn === codes.paintFormXObjectEnd) {
      const saved = stack.pop();
      if (saved) ctm = saved;
    } else {
      for (const m of imagePlaces(fn, args, codes)) paint(mul(ctm, m));
    }
  }
  return cells.size / (GRID * GRID);
}

/** 글자 인식으로 읽을 쪽인지. layerChars 는 빈칸을 뺀 글 층 글자 수. cover 는 글 층이 짧을 때만 부른다 */
export function isOcrTarget(layerChars: number, cover: (enough: number) => number): boolean {
  if (layerChars === 0) return true;
  if (layerChars <= SHORT_LAYER_CHARS) return cover(MIN_IMAGE_COVER) >= MIN_IMAGE_COVER;
  return false;
}

/** 띄어 쓴 덩어리 하나와 그 안 낱말 신뢰도의 평균 */
export interface ReadToken { text: string; confidence: number }
export interface ReadLine { text: string; confidence: number; tokens?: ReadToken[] }
/** 글자 인식으로 읽는 쪽의 종류. empty 는 글 층 없는 쪽(스캔), short 는 글 층이 짧은 그림 쪽 */
export type PageKind = 'empty' | 'short';
/**
 * 쪽 종류마다 줄을 남기는 줄 신뢰도. sure 이상이면 낱말 꼴이 없어도 남기고, min 이상이면 낱말 꼴이 있을 때 남긴다.
 * 스캔 쪽은 맞는 줄도 신뢰도가 낮기도 하다. 글 층이 짧은 쪽의 그림 글은 화면 글이라 화질을 낮춰도 맞는 줄이 80 아래로 내려가지 않았고, 사진과 꾸민 글꼴의 오독은 대개 64~73 이었다 (spec 20.10)
 */
const LINE_CONFIDENCE: Record<PageKind, { sure: number; min: number }> = {
  empty: { sure: 90, min: 55 },
  short: { sure: Infinity, min: 75 },
};
/** 글자나 숫자가 하나도 없는 줄(기호뿐)은 신뢰도와 상관없이 버린다 */
export const LETTER = /[가-힣0-9A-Za-z]/;
/** 낱말 꼴: 한글 두 자, 숫자 두 자, 영문 네 자, 숫자 뒤 한글 단위(5월, 3만), 구분자 낀 숫자(5/3, 3:30, 0.5) */
const WORD = /[가-힣]{2,}|[0-9]{2,}|[A-Za-z]{4,}|[0-9][가-힣]|[0-9][./:][0-9]/;

/**
 * 글 층이 짧은 쪽에서 줄 신뢰도가 RESCUE_LINE 이상 min 미만이어도, 신뢰도 SURE_TOKEN 이상인 낱말 꼴 덩어리가 SURE_TOKENS 개 이상이면 남긴다.
 * 맞는 낱말 여럿에 배지 글자나 깨진 조각이 끼면 줄 신뢰도가 내려가 줄째 버려졌다. 그렇게 남긴 줄에서는 한글이 없고 신뢰도가 DROP_TOKEN 미만인 덩어리를 뺀다 (spec 20.10)
 */
const RESCUE_LINE = 60;
const SURE_TOKEN = 80;
const SURE_TOKENS = 3;
const DROP_TOKEN = 70;
const SYLLABLE = /[가-힣]/;
/** 읽은 줄에서 남길 글. 버리면 null */
export function pickReadLine(line: ReadLine, kind: PageKind): string | null {
  const { sure, min } = LINE_CONFIDENCE[kind];
  if (!LETTER.test(line.text)) return null;
  if (line.confidence >= sure || (line.confidence >= min && WORD.test(line.text))) return line.text;
  if (kind === 'empty' || !line.tokens || line.confidence < RESCUE_LINE) return null;
  if (line.tokens.filter((token) => token.confidence >= SURE_TOKEN && WORD.test(token.text)).length < SURE_TOKENS) return null;
  return line.tokens.filter((token) => SYLLABLE.test(token.text) || token.confidence >= DROP_TOKEN).map((token) => token.text).join(' ');
}

// 그림 첨부의 문턱 (spec 6.2). 화면에는 신뢰도 0 인데 맞는 줄이 있어, 낮은 줄이 대부분인 그림에서만 줄마다 거른다
const SURE_IMAGE = 90;
const LOW_LINE = 50;
const LOW_LINE_PERCENT = 70;
const WORD_LINE = 40;

/** 그림 한 장에서 읽은 줄 가운데 남길 줄. 입력의 부분 목록(같은 객체, 같은 순서)으로 돌려준다 (spec 6.2) */
export function pickImageLines(lines: ReadLine[]): ReadLine[] {
  const sureWord = lines.some((line) => line.tokens?.some((token) => token.confidence >= SURE_IMAGE && WORD.test(token.text)));
  const lettered = lines.filter((line) => LETTER.test(line.text));
  const clean = lettered.length > 0 && lettered.every((line) => line.confidence >= SURE_IMAGE);
  if (!sureWord && !clean) return [];
  // 비율을 곱하면 90 * 0.7 이 63 보다 작아져 정확히 70%인 그림이 갈린다. 정수로 맞댄다
  if (lettered.filter((line) => line.confidence < LOW_LINE).length * 100 <= lettered.length * LOW_LINE_PERCENT) return lines;
  return lines.filter((line) =>
    (LETTER.test(line.text) && line.confidence >= SURE_IMAGE)
    || (WORD.test(line.text) && line.confidence >= WORD_LINE)
    || line.tokens?.some((token) => token.confidence >= SURE_TOKEN && WORD.test(token.text)),
  );
}
