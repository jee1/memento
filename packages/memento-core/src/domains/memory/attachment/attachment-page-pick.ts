/** PDF 쪽 글자 읽기의 순수 규칙: 읽을 쪽 고르기, 읽은 줄 거르기 (#2130, spec 20.10) */

/** 빈칸을 뺀 글 층 글자가 이 수 이하인 쪽만 「글 층이 짧은 쪽」이다 */
export const SHORT_LAYER_CHARS = 50;
/** 그림이 쪽 넓이의 이 비율 이상을 덮어야 읽는다 */
export const MIN_IMAGE_COVER = 0.05;

/** pdfjs 의 OPS 표 가운데 쓰는 것. 값은 pdfjs 가 주는 숫자 */
export interface PdfOps {
  save: number; restore: number; transform: number;
  paintFormXObjectBegin: number; paintFormXObjectEnd: number;
  paintImageXObject: number; paintInlineImageXObject: number; paintImageMaskXObject: number;
  paintImageXObjectRepeat: number; paintInlineImageXObjectGroup: number; paintSolidColorImageMask: number;
}
export interface OperatorList { fnArray: ArrayLike<number>; argsArray: ArrayLike<unknown> }

/** 쪽을 나누는 격자 한 변의 칸 수 */
const GRID = 64;
/** 숫자 여섯 개로 된 행렬. 아니면 null */
function matrixOf(args: unknown): number[] | null {
  if (!Array.isArray(args) || args.length < 6) return null;
  const head = args.slice(0, 6);
  return head.every((v) => typeof v === 'number') ? head : null;
}
/** ctm = ctm × m (PDF 의 cm 과 같다) */
function mul(m: number[], n: number[]): number[] {
  return [
    m[0]! * n[0]! + m[2]! * n[1]!, m[1]! * n[0]! + m[3]! * n[1]!,
    m[0]! * n[2]! + m[2]! * n[3]!, m[1]! * n[2]! + m[3]! * n[3]!,
    m[0]! * n[4]! + m[2]! * n[5]! + m[4]!, m[1]! * n[4]! + m[3]! * n[5]! + m[5]!,
  ];
}

/** 쪽(view = [x0, y0, x1, y1], PDF 단위) 넓이 가운데 그림이 덮는 비율(0~1) */
export function imageCover(ops: OperatorList, view: readonly number[], codes: PdfOps): number {
  const width = view[2]! - view[0]!;
  const height = view[3]! - view[1]!;
  if (width <= 0 || height <= 0) return 0;
  const imageFns = new Set<number>([
    codes.paintImageXObject, codes.paintInlineImageXObject, codes.paintImageMaskXObject,
    codes.paintImageXObjectRepeat, codes.paintInlineImageXObjectGroup, codes.paintSolidColorImageMask,
  ]);
  let ctm = [1, 0, 0, 1, 0, 0];
  const stack: number[][] = [];
  const cells = new Set<number>();
  const paint = () => {
    const xs: number[] = [];
    const ys: number[] = [];
    for (const [x, y] of [[0, 0], [1, 0], [0, 1], [1, 1]] as const) {
      xs.push(ctm[0]! * x + ctm[2]! * y + ctm[4]!);
      ys.push(ctm[1]! * x + ctm[3]! * y + ctm[5]!);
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
    } else if (imageFns.has(fn)) {
      paint();
    }
  }
  return cells.size / (GRID * GRID);
}

/** 글자 인식으로 읽을 쪽인지. layerChars 는 빈칸을 뺀 글 층 글자 수. cover 는 글 층이 짧을 때만 부른다 */
export function isOcrTarget(layerChars: number, cover: () => number): boolean {
  if (layerChars === 0) return true;
  if (layerChars <= SHORT_LAYER_CHARS) return cover() >= MIN_IMAGE_COVER;
  return false;
}

export interface ReadLine { text: string; confidence: number }
const SURE_LINE = 90;
const MIN_LINE = 55;
const WORD = /[가-힣]{2,}|[0-9]{2,}|[A-Za-z]{4,}/;
/** 읽은 줄을 남길지 */
export function keepReadLine(line: ReadLine): boolean {
  if (line.confidence >= SURE_LINE) return true;
  return line.confidence >= MIN_LINE && WORD.test(line.text);
}

const squeeze = (s: string) => s.normalize('NFC').replace(/\s+/g, '');

/** 읽은 글(줄바꿈으로 나뉜 줄들)에서 빈칸을 뺀 꼴이 그 쪽 글 층(빈칸을 뺀 꼴)에 이미 든 줄을 버린다 */
export function dropLayerLines(read: string, layer: string): string {
  const layerSqueezed = squeeze(layer);
  if (layerSqueezed === '') return read;
  return read
    .split('\n')
    .filter((line) => {
      const s = squeeze(line);
      return s !== '' && !layerSqueezed.includes(s);
    })
    .join('\n');
}
