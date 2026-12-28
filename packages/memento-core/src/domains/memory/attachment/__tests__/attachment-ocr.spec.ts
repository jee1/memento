import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import {
  DECODE_MAX_PIXELS, READ_MAX_PIXELS, cropGrey, doubleGrey, findColumnCuts, greyToPgm, mergeTwoPassLines, pageRenderScale, readSize,
  toGrey, upscaleFactor, type OcrPage, type OcrWord,
} from '../attachment-ocr.js';

const word = (text: string, x0: number, x1: number, y0 = 10, y1 = 30): OcrWord => ({ text, bbox: { x0, y0, x1, y1 } });
const page = (...lines: OcrWord[][]) => ({ blocks: [{ paragraphs: [{ lines: lines.map((words) => ({ words, confidence: 90 })) }] }] });

describe('attachment OCR sizing', () => {
  it('doubles narrow images only while the doubled size stays under the read cap', () => {
    expect(upscaleFactor(1280, 720)).toBe(2);
    expect(upscaleFactor(1920, 1080)).toBe(2);
    expect(upscaleFactor(2560, 1440)).toBe(1);
    expect(upscaleFactor(1200, 6900)).toBe(1);
  });

  it('shrinks images over the read cap and keeps the aspect ratio', () => {
    expect(readSize(1280, 720)).toEqual({ width: 1280, height: 720 });
    const phone = readSize(4000, 3000);
    expect(phone.width * phone.height).toBeLessThanOrEqual(READ_MAX_PIXELS);
    expect(phone.width / phone.height).toBeCloseTo(4 / 3, 2);
    expect(DECODE_MAX_PIXELS).toBeGreaterThan(8064 * 6048);
  });

  it('uses the same integer luma weights as PIL', () => {
    expect([...toGrey(Uint8Array.from([255, 0, 0, 0, 255, 0, 0, 0, 255]), 3, 1, 3)]).toEqual([76, 150, 29]);
  });
});

describe('pageRenderScale', () => {
  it('renders at 100dpi when the pixel count stays under the read cap', () => {
    expect(pageRenderScale(595, 842)).toBe(100 / 72);
  });

  it('lowers the scale so the rendered size stays within 1% of the read cap', () => {
    const scale = pageRenderScale(14400, 14400);
    const pixels = Math.floor(14400 * scale) ** 2;
    expect(pixels).toBeLessThanOrEqual(READ_MAX_PIXELS);
    expect(pixels).toBeGreaterThanOrEqual(READ_MAX_PIXELS * 0.99);
  });
});

describe('doubleGrey', () => {
  const width = 40;
  const height = 30;
  const sharp = createRequire(import.meta.url)('sharp') as (input: Buffer, options: object) => {
    resize(options: object): { raw(): { toBuffer(options: object): Promise<{ data: Buffer; info: { channels: number } }> } };
  };

  /** 쪽 글자 읽기의 품질은 sharp 로 키운 그림으로 쟀다(spec 20.2). 같은 화소가 나와야 그 값이 이어진다 */
  async function differences(value: (x: number, y: number) => number): Promise<number[]> {
    const src = Uint8Array.from({ length: width * height }, (_, i) => value(i % width, Math.floor(i / width)));
    const { data, info } = await sharp(Buffer.from(src), { raw: { width, height, channels: 1 } })
      .resize({ width: width * 2, height: height * 2, kernel: 'lanczos3' })
      .raw()
      .toBuffer({ resolveWithObject: true });
    return [...doubleGrey(src, width, height)].map((v, i) => Math.abs(v - data[i * info.channels]!));
  }

  it('matches sharp within one grey level on a smooth pattern', async () => {
    const diff = await differences((x, y) => 128 + Math.round(60 * Math.sin(x / 5) * Math.cos(y / 7)));
    expect(Math.max(...diff)).toBeLessThanOrEqual(1);
  });

  it('matches sharp on black strokes over white', async () => {
    const diff = await differences((x, y) => (x % 9 < 2 || y % 11 < 2 ? 20 : 250));
    expect(diff.filter((d) => d > 1).length / diff.length).toBeLessThan(0.02);
  });
});

describe('cropGrey and greyToPgm', () => {
  it('cuts a column band and writes it as an uncompressed P5 file', () => {
    const band = cropGrey(Uint8Array.from([0, 1, 2, 3, 4, 5, 6, 7]), 4, 2, 1, 3);
    expect(greyToPgm(band, 2, 2)).toEqual(Buffer.concat([Buffer.from('P5\n2 2\n255\n'), Buffer.from([1, 2, 5, 6])]));
  });
});

describe('findColumnCuts', () => {
  const width = 1000;
  const height = 400;
  const image = (sidebar: number) => {
    const grey = new Uint8Array(width * height).fill(255);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < sidebar; x++) grey[y * width + x] = 230;
      // 글자 줄마다 다른 자리에 짧은 낱말을 둔다. 한 열이 글자인 줄은 세 줄에 하나뿐이다
      const band = Math.floor(y / 40);
      if (y % 40 < 12) for (let x = 300 + (band % 3) * 200; x < 380 + (band % 3) * 200; x++) grey[y * width + x] = 20;
      if (y % 40 < 12) for (let x = 20 + (band % 3) * 60; x < 70 + (band % 3) * 60; x++) grey[y * width + x] = 20;
    }
    return grey;
  };

  it('cuts where a sidebar background meets the body', () => {
    expect(findColumnCuts(image(220), width, height)).toEqual([220]);
  });

  it('does not cut a plain page', () => {
    expect(findColumnCuts(image(0), width, height)).toEqual([]);
  });

  it('does not cut through text crossing the boundary', () => {
    const grey = image(220);
    for (let y = 100; y < 112; y++) for (let x = 200; x < 260; x++) grey[y * width + x] = 20;
    expect(findColumnCuts(grey, width, height)).toEqual([]);
  });
});

describe('mergeTwoPass', () => {
  const mergeTwoPass = (korEng: OcrPage, english: OcrPage) => mergeTwoPassLines(korEng, english).map((l) => l.text).join('\n');

  it('replaces a unit misread by the Korean model with the English reading inside its box', () => {
    const korEng = page([word('용량', 0, 40), word('84.668', 50, 120)]);
    const english = page([word('84.6GB', 52, 118)]);
    expect(mergeTwoPass(korEng, english)).toBe('용량 84.6GB');
  });

  it('keeps the Korean reading when the English word spills outside the box', () => {
    const korEng = page([word('10', 0, 20), word('시', 21, 35)]);
    const english = page([word('104]', 0, 36)]);
    expect(mergeTwoPass(korEng, english)).toBe('10시');
  });

  it('keeps words with Hangul and rejects candidates without letters', () => {
    const korEng = page([word('가격', 0, 40), word('2027', 60, 100)]);
    const english = page([word('20227', 60, 100)]);
    expect(mergeTwoPass(korEng, english)).toBe('가격 2027');
  });

  it('mergeTwoPassLines 는 띄어 쓴 자리로 나눈 덩어리와 낱말 신뢰도 평균을 낸다', () => {
    const korEng = page([{ ...word('은', 0, 20), confidence: 90 }, { ...word('빛', 21, 40), confidence: 70 }, { ...word('마을', 60, 100), confidence: 95 }, word('옆', 120, 140)]);
    expect(mergeTwoPassLines(korEng, page())).toEqual([
      { text: '은빛 마을 옆', confidence: 90, tokens: [{ text: '은빛', confidence: 80 }, { text: '마을', confidence: 95 }, { text: '옆', confidence: 90 }] },
    ]);
  });

  it('mergeTwoPassLines 는 바꾼 영숫자 덩어리에 영어 신뢰도를, 같은 글이면 두 읽기 중 높은 쪽을 쓴다', () => {
    const korEng = page([
      { ...word('API', 0, 60), confidence: 40 }, { ...word('Ho|', 80, 140), confidence: 30 }, { ...word('2024', 160, 220), confidence: 90 }, { ...word('응답', 240, 300), confidence: 95 },
    ]);
    const english = page([{ ...word('API', 2, 58), confidence: 92 }, { ...word('HDMI', 82, 138), confidence: 88 }, { ...word('2024', 162, 218), confidence: 60 }]);
    expect(mergeTwoPassLines(korEng, english)[0]!.tokens).toEqual([
      { text: 'API', confidence: 92 }, { text: 'HDMI', confidence: 88 }, { text: '2024', confidence: 90 }, { text: '응답', confidence: 95 },
    ]);
  });

  it('mergeTwoPassLines 는 영어 낱말에 신뢰도가 없으면 kor+eng 신뢰도를 쓴다', () => {
    const korEng = page([{ ...word('API', 0, 60), confidence: 40 }]);
    expect(mergeTwoPassLines(korEng, page([word('API', 2, 58)]))[0]!.tokens).toEqual([{ text: 'API', confidence: 40 }]);
  });
});
