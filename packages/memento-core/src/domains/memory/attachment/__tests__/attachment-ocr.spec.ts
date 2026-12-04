import { describe, expect, it } from 'vitest';
import {
  DECODE_MAX_PIXELS, READ_MAX_PIXELS, findColumnCuts, mergeTwoPass, readSize, toGrey, upscaleFactor, type OcrWord,
} from '../attachment-ocr.js';

const word = (text: string, x0: number, x1: number, y0 = 10, y1 = 30): OcrWord => ({ text, bbox: { x0, y0, x1, y1 } });
const page = (...lines: OcrWord[][]) => ({ blocks: [{ paragraphs: [{ lines: lines.map((words) => ({ words })) }] }] });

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
});
