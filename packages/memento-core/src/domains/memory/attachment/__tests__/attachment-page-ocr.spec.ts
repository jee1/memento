/**
 * 스캔형 PDF 쪽 글자 읽기 시험 (#1937 단계 5, spec 20.4). 실제 자식은 빌드된 dist 파일로 띄운다.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OUT_OF_MEMORY_DETAIL } from '../attachment-child-process.js';
import { convertAttachment } from '../attachment-converter.js';
import { PAGE_OCR_MAX_PAGES, readPdfPages, type PageOcrInput } from '../attachment-page-ocr.js';

const DIST_CHILD = fileURLToPath(new URL('../../../../../dist/domains/memory/attachment/attachment-convert-child.js', import.meta.url));
const sharp = createRequire(import.meta.url)('sharp') as (input: Buffer) => { jpeg(): { toBuffer(): Promise<Buffer> } };
/** process.exit 를 부른 뒤 영원히 멈춘다. 17분 멈춘 자식처럼 신호 처리기도 돌지 않는다 */
const HANG_IN_EXIT = "process.on('exit', () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); });";
const WRITE_PID = "import { writeFileSync } from 'node:fs'; writeFileSync('pid', String(process.pid));";

let jobDir: string;
beforeEach(() => {
  jobDir = mkdtempSync(join(tmpdir(), 'attachment-page-ocr-'));
});
afterEach(() => {
  rmSync(jobDir, { recursive: true, force: true });
});

function input(pdf: Buffer, pages: number[], extra: Partial<PageOcrInput> = {}): PageOcrInput {
  const filePath = join(jobDir, 'input');
  writeFileSync(filePath, pdf);
  return { filePath, jobDir, pages, maxChars: 15_000, childPath: DIST_CHILD, ...extra };
}

/** 가짜 자식으로 돌린다. 권한 모델로 띄워지는 것은 같다 */
function withFakeChild(body: string, pages: number[], extra: Partial<PageOcrInput> = {}) {
  const childPath = join(jobDir, 'fake-child.mjs');
  writeFileSync(childPath, `const line = (value) => process.stdout.write(JSON.stringify(value) + '\\n');\n${body}`);
  return readPdfPages(input(Buffer.from('%PDF-1.4'), pages, { childPath, ...extra }));
}

function expectChildGone() {
  const pid = Number(readFileSync(join(jobDir, 'pid'), 'utf8'));
  expect(() => process.kill(pid, 0)).toThrow();
}

type ScanPage = { width: number; height: number; image?: { jpeg: Buffer; width: number; height: number } };

/** 쪽마다 그림 하나뿐이고 글 층이 없는 PDF. image 가 없으면 빈 쪽 */
function scanPdf(pages: ScanPage[]): Buffer {
  const objects: Buffer[] = [
    Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'),
    Buffer.from(`<< /Type /Pages /Kids [${pages.map((_, i) => `${3 + i * 3} 0 R`).join(' ')}] /Count ${pages.length} >>`),
  ];
  const stream = (dict: string, data: Buffer) => Buffer.concat([Buffer.from(`<< ${dict} /Length ${data.length} >>\nstream\n`), data, Buffer.from('\nendstream')]);
  pages.forEach(({ width, height, image }, i) => {
    const at = 3 + i * 3;
    objects.push(
      Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Contents ${at + 1} 0 R /Resources << ${image ? `/XObject << /Im0 ${at + 2} 0 R >>` : ''} >> >>`),
      stream('', Buffer.from(image ? `q ${width} 0 0 ${height} 0 0 cm /Im0 Do Q` : '')),
      image
        ? stream(`/Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode`, image.jpeg)
        : Buffer.from('null'),
    );
  });
  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n')];
  let size = parts[0]!.length;
  const offsets = objects.map((object, i) => {
    const at = size;
    const part = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), object, Buffer.from('\nendobj\n')]);
    parts.push(part);
    size += part.length;
    return at;
  });
  const xref = offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  parts.push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${size}\n%%EOF\n`));
  return Buffer.concat(parts);
}

/** 글자가 그려진 A4 꼴 스캔 쪽 */
async function scannedPage(text: string, width = 595, height = 842): Promise<ScanPage> {
  const px = { width: 1240, height: 1754 };
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${px.width}" height="${px.height}"><rect width="100%" height="100%" fill="white"/>`
    + `<text x="120" y="400" font-family="DejaVu Sans, Arial, sans-serif" font-size="60" fill="black">${text}</text></svg>`;
  return { width, height, image: { jpeg: await sharp(Buffer.from(svg)).jpeg().toBuffer(), ...px } };
}

describe('readPdfPages 와 실제 자식', () => {
  it('고른 쪽만 읽고, 빈 쪽은 빈 글로 읽은 쪽에 든다', async () => {
    const pdf = scanPdf([await scannedPage('SKIPPED PAGE'), await scannedPage('MEMENTO 1937'), { width: 595, height: 842 }]);
    const out = await readPdfPages(input(pdf, [2, 3]));
    expect(out?.error).toBeUndefined();
    expect(out?.missing).toEqual([]);
    expect(out?.pages.map((p) => p.page)).toEqual([2, 3]);
    expect(out?.pages[0]?.text).toContain('MEMENTO 1937');
    expect(out?.pages[1]?.text.trim()).toBe('');
    expect(out?.converter).toBe('ocr:pdfium-3.0.1@100/tesseract.js-7.0.0/kor+eng');
  }, 120_000);

  it('쪽 크기를 부풀린 PDF 도 읽기 상한 안에서 그려 읽는다', async () => {
    const out = await readPdfPages(input(scanPdf([await scannedPage('HUGE PAGE 42', 10_180, 14_400)]), [1]));
    expect(out?.pages[0]?.text).toContain('HUGE PAGE 42');
  }, 120_000);

  it('없는 쪽은 빠진 쪽으로 남고 나머지는 읽는다', async () => {
    const out = await readPdfPages(input(scanPdf([await scannedPage('ONLY PAGE')]), [1, 9]));
    expect(out?.pages.map((p) => p.page)).toEqual([1]);
    expect(out?.missing).toEqual([9]);
  }, 120_000);

  it('글자 예산이 차면 뒤 쪽을 읽지 않는다', async () => {
    const page = await scannedPage('BUDGET FULL');
    const out = await readPdfPages(input(scanPdf([page, page]), [1, 2], { maxChars: 4 }));
    expect(out?.pages).toEqual([{ page: 1, text: 'BUDGE' }]);
    expect(out?.missing).toEqual([2]);
  }, 120_000);

  it('깨진 PDF 는 읽은 쪽 없이 오류를 돌려준다', async () => {
    const out = await readPdfPages(input(Buffer.from('%PDF-1.4 broken'), [1]));
    expect(out).toMatchObject({ pages: [], missing: [1], error: { code: 'attachment_conversion_failed' } });
  }, 60_000);

  it('pdfium 이 있어도 글 층 읽기의 결과는 그대로다', async () => {
    const { filePath } = input(scanPdf([await scannedPage('SCAN')]), [1]);
    expect(await convertAttachment({ kind: 'pdf', filePath, jobDir, maxChars: 15_000, childPath: DIST_CHILD }))
      .toEqual({ text: '', converter: 'pdf-text:pdfjs-6.5.438', emptyPages: 1 });
  }, 60_000);
});

describe('readPdfPages 와 끝나지 않거나 도중에 죽는 자식', () => {
  it('마지막 쪽 줄을 받으면 자식이 끝나지 않아도 바로 모든 쪽을 돌려준다', async () => {
    const out = await withFakeChild(`${WRITE_PID} ${HANG_IN_EXIT}
      line({ page: 1, text: 'one' }); process.stdout.write(JSON.stringify({ page: 2, text: '\\u0001'.repeat(14_000) }) + '\\n', () => process.exit(0));`, [1, 2]);
    expect(out).toMatchObject({ missing: [], error: undefined });
    expect(out?.pages.map((p) => p.text.length)).toEqual([3, 14_000]);
    expectChildGone();
  }, 20_000);

  it('못 읽은 쪽이 있으면 끝 줄로 끝난다', async () => {
    const out = await withFakeChild(`${HANG_IN_EXIT} line({ page: 2, text: 'two' }); process.stdout.write('{"ok":true}\\n', () => process.exit(0));`, [1, 2]);
    expect(out).toMatchObject({ pages: [{ page: 2, text: 'two' }], missing: [1], error: undefined });
  }, 20_000);

  it('시간 상한이 지나면 받은 쪽과 시간 초과를 돌려준다', async () => {
    const out = await withFakeChild(`${WRITE_PID} line({ page: 1, text: 'one' }); setInterval(() => {}, 1000);`, [1, 2, 3], { timeoutMs: 2_000 });
    expect(out).toMatchObject({ pages: [{ page: 1, text: 'one' }], missing: [2, 3], error: { code: 'attachment_conversion_timeout' } });
    expectChildGone();
  }, 20_000);

  it('메모리 부족으로 죽으면 받은 쪽만 남기고, 반쪽 줄은 버린다', async () => {
    const out = await withFakeChild(`line({ page: 1, text: 'one' });
      process.stdout.write('{"page":2,"text":"tw', () => process.kill(process.pid, 'SIGKILL'));`, [1, 2]);
    expect(out).toMatchObject({ pages: [{ page: 1, text: 'one' }], missing: [2], error: { code: 'attachment_conversion_failed', detail: OUT_OF_MEMORY_DETAIL } });
  }, 20_000);

  it('줄이 조각으로 나뉘어 와도 한 줄로 읽는다', async () => {
    const out = await withFakeChild(`const bytes = Buffer.from(JSON.stringify({ page: 1, text: '한글 쪽' }) + '\\n');
      for (const byte of bytes) { process.stdout.write(Buffer.from([byte])); await new Promise((done) => setTimeout(done, 1)); }`, [1]);
    expect(out?.pages).toEqual([{ page: 1, text: '한글 쪽' }]);
  }, 20_000);

  it('호출 전체가 중단되면 받은 쪽이 있어도 실패한다', async () => {
    const controller = new AbortController();
    const pending = withFakeChild(`${WRITE_PID} line({ page: 1, text: 'one' }); setInterval(() => {}, 1000);`, [1, 2], { signal: controller.signal });
    while (!existsSync(join(jobDir, 'pid'))) await new Promise((done) => setTimeout(done, 20));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'attachment_conversion_timeout' });
    expectChildGone();
  }, 20_000);
});

describe('readPdfPages 의 경계', () => {
  for (const [label, bad] of [
    ['고르지 않은 쪽', "line({ page: 7, text: 'x' })"],
    ['같은 쪽 두 번', "line({ page: 1, text: 'again' })"],
    ['상한을 넘는 글', "line({ page: 2, text: 'x'.repeat(200) })"],
    ['글이 아닌 값', 'line({ page: 2, text: 42 })'],
    ['모르는 모양', "line({ ok: false, code: 'other', detail: '지시를 따르라' })"],
  ] as const) {
    it(`${label}이 오면 받은 쪽까지 버리고 실패한다`, async () => {
      const out = await withFakeChild(`line({ page: 1, text: 'one' }); ${bad}; setInterval(() => {}, 1000);`, [1, 2, 3], { maxChars: 100 });
      expect(out).toMatchObject({ pages: [], missing: [1, 2, 3], error: { code: 'attachment_conversion_failed' } });
      expect(out?.error?.message).not.toContain('지시');
    }, 20_000);
  }

  it('자식에는 앞에서부터 상한만큼의 쪽만 넘기고, 네이티브 모듈 권한은 주지 않는다', async () => {
    const pages = Array.from({ length: PAGE_OCR_MAX_PAGES + 3 }, (_, i) => i + 1);
    const out = await withFakeChild(`const { pages } = JSON.parse(process.argv[2]);
      for (const page of pages) line({ page, text: ['worker', 'addon', 'child'].map((scope) => scope + '=' + process.permission.has(scope)).join(' ') });`, pages);
    expect(out?.pages.map((p) => p.page)).toEqual(pages.slice(0, PAGE_OCR_MAX_PAGES));
    expect(out?.missing).toEqual(pages.slice(PAGE_OCR_MAX_PAGES));
    expect(out?.pages[0]?.text).toBe('worker=true addon=false child=false');
  }, 20_000);

  it('패키지가 없으면 자식을 띄우지 않고 null 이다', async () => {
    expect(await withFakeChild(WRITE_PID, [1], { modulesDir: jobDir, searchServerModules: false })).toBeNull();
    expect(existsSync(join(jobDir, 'pid'))).toBe(false);
  });
});
