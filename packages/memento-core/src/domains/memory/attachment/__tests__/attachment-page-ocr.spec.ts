/**
 * 스캔형 PDF 쪽 글자 읽기 시험 (#1937 단계 5, spec 20.4). 실제 자식은 빌드된 dist 파일로 띄운다.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OUT_OF_MEMORY_DETAIL } from '../attachment-child-process.js';
import { convertAttachment } from '../attachment-converter.js';
import { PAGE_OCR_MAX_PAGES, fillOcrSlots, readPdfPages, type PageOcrInput } from '../attachment-page-ocr.js';
import { blankPage, buildPdf, imagePage, scannedPage, textPage } from './pdf-fixtures.js';

const DIST_CHILD = fileURLToPath(new URL('../../../../../dist/domains/memory/attachment/attachment-convert-child.js', import.meta.url));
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

describe('readPdfPages 와 실제 자식', () => {
  it('고른 쪽만 읽고, 빈 쪽은 빈 글로 읽은 쪽에 든다', async () => {
    const pdf = buildPdf([await scannedPage('SKIPPED PAGE'), await scannedPage('MEMENTO 1937'), blankPage]);
    const out = await readPdfPages(input(pdf, [2, 3]));
    expect(out?.error).toBeUndefined();
    expect(out?.missing).toEqual([]);
    expect(out?.pages.map((p) => p.page)).toEqual([2, 3]);
    expect(out?.pages[0]?.text).toContain('MEMENTO 1937');
    expect(out?.pages[1]?.text.trim()).toBe('');
    expect(out?.converter).toBe('ocr:pdfium-3.0.1@100/tesseract.js-7.0.0r2/kor+eng');
  }, 120_000);

  it('쪽 크기를 부풀린 PDF 도 읽기 상한 안에서 그려 읽는다', async () => {
    const out = await readPdfPages(input(buildPdf([await scannedPage('HUGE PAGE 42', 10_180, 14_400)]), [1]));
    expect(out?.pages[0]?.text).toContain('HUGE PAGE 42');
  }, 120_000);

  it('없는 쪽은 빠진 쪽으로 남고 나머지는 읽는다', async () => {
    const out = await readPdfPages(input(buildPdf([await scannedPage('ONLY PAGE')]), [1, 9]));
    expect(out?.pages.map((p) => p.page)).toEqual([1]);
    expect(out?.missing).toEqual([9]);
  }, 120_000);

  it('글자 예산이 차면 뒤 쪽을 읽지 않는다', async () => {
    const page = await scannedPage('BUDGET FULL');
    const out = await readPdfPages(input(buildPdf([page, page]), [1, 2], { maxChars: 4 }));
    expect(out?.pages).toEqual([{ page: 1, text: 'BUDGE' }]);
    expect(out?.missing).toEqual([2]);
  }, 120_000);

  it('깨진 PDF 는 읽은 쪽 없이 오류를 돌려준다', async () => {
    const out = await readPdfPages(input(Buffer.from('%PDF-1.4 broken'), [1]));
    expect(out).toMatchObject({ pages: [], missing: [1], error: { code: 'attachment_conversion_failed' } });
  }, 60_000);

  it('pdfium 이 있어도 글 층 읽기의 결과는 그대로다', async () => {
    const { filePath } = input(buildPdf([await scannedPage('SCAN')]), [1]);
    expect(await convertAttachment({ kind: 'pdf', filePath, jobDir, maxChars: 15_000, childPath: DIST_CHILD }))
      .toEqual({ text: '', converter: 'pdf-text:pdfjs-6.5.438', emptyPages: 1 });
  }, 60_000);

  it('글 층이 짧고 그림이 쪽의 일부를 덮는 쪽은 그림의 글을 글 층 뒤에 보탠다', async () => {
    const { filePath } = input(buildPdf([await imagePage('TITLE 7', 'MEMENTO BODY 2130', { x: 0, y: 421, width: 297.5, height: 421 })]), [1]);
    const pageOcr = { maxPages: 12, budgetChars: 15_000 };
    const out = await convertAttachment({ kind: 'pdf', filePath, jobDir, maxChars: 15_000, childPath: DIST_CHILD, pageOcr });
    expect(out.text.startsWith('TITLE 7\n')).toBe(true);
    expect(out.text).toContain('MEMENTO BODY 2130');
    expect(out.ocrPages).toEqual({ read: 1, missing: 0 });
    expect(out.converter).toBe('pdf-text:pdfjs-6.5.438+ocr:pdfium-3.0.1@100/tesseract.js-7.0.0r2/kor+eng');
    expect(out.emptyPages).toBe(0);
  }, 120_000);

  it('그림의 글이 글 층과 같으면 보태는 줄이 없다', async () => {
    const { filePath } = input(buildPdf([await imagePage('MEMENTO BODY 2130', 'MEMENTO BODY 2130')]), [1]);
    const pageOcr = { maxPages: 12, budgetChars: 15_000 };
    const out = await convertAttachment({ kind: 'pdf', filePath, jobDir, maxChars: 15_000, childPath: DIST_CHILD, pageOcr });
    expect(out.text).toBe('MEMENTO BODY 2130');
    expect(out.ocrPages).toEqual({ read: 1, missing: 0 });
    expect(out.converter).toBe('pdf-text:pdfjs-6.5.438+ocr:pdfium-3.0.1@100/tesseract.js-7.0.0r2/kor+eng');
  }, 120_000);

  it('글 층이 짧아도 그림이 작으면 읽지 않는다', async () => {
    const { filePath } = input(buildPdf([await imagePage('TITLE 7', 'MEMENTO BODY 2130', { x: 0, y: 0, width: 100, height: 100 })]), [1]);
    const pageOcr = { maxPages: 12, budgetChars: 15_000 };
    const out = await convertAttachment({ kind: 'pdf', filePath, jobDir, maxChars: 15_000, childPath: DIST_CHILD, pageOcr });
    expect(out).toEqual({ text: 'TITLE 7', converter: 'pdf-text:pdfjs-6.5.438', emptyPages: 0 });
  }, 120_000);

  it('글 층이 짧고 그림이 없으면 읽지 않는다', async () => {
    const { filePath } = input(buildPdf([textPage('TITLE 7')]), [1]);
    const pageOcr = { maxPages: 12, budgetChars: 15_000 };
    const out = await convertAttachment({ kind: 'pdf', filePath, jobDir, maxChars: 15_000, childPath: DIST_CHILD, pageOcr });
    expect(out).toEqual({ text: 'TITLE 7', converter: 'pdf-text:pdfjs-6.5.438', emptyPages: 0 });
  }, 120_000);

  it('글 층이 충분한 쪽은 그림이 있어도 켜기 전과 글자 하나 다르지 않다', async () => {
    const layer = Array.from({ length: 12 }, (_, i) => `Line ${i + 1} of a page that has a full text layer`).join('\n');
    const { filePath } = input(buildPdf([await imagePage(layer, 'MEMENTO BODY 2130'), textPage('Second page')]), [1, 2]);
    const options = { kind: 'pdf' as const, filePath, jobDir, maxChars: 15_000, childPath: DIST_CHILD };
    const off = await convertAttachment(options);
    const on = await convertAttachment({ ...options, pageOcr: { maxPages: 12, budgetChars: 15_000 } });
    expect(on).toEqual(off);
    expect(on).not.toHaveProperty('ocrPages');
  }, 120_000);

  it('빈칸뿐인 글 층은 글 층 없는 쪽으로 읽고 짧은 쪽으로 세지 않는다', async () => {
    const { filePath } = input(buildPdf([{ ...(await scannedPage('SCANNED TWO')), text: ' ' }]), [1]);
    const pageOcr = { maxPages: 12, budgetChars: 15_000 };
    const out = await convertAttachment({ kind: 'pdf', filePath, jobDir, maxChars: 15_000, childPath: DIST_CHILD, pageOcr });
    expect(out.emptyPages).toBe(1);
    expect(out.ocrPages).toEqual({ read: 1, missing: 0 });
    expect(out.text).toContain('SCANNED TWO');
    expect(out.text.startsWith('\n')).toBe(false);
  }, 120_000);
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

  it('따로 정하지 않으면 시간 상한은 120초다', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let settled = false;
      const pending = withFakeChild(`${WRITE_PID} setInterval(() => {}, 1000);`, [1]).finally(() => { settled = true; });
      while (!existsSync(join(jobDir, 'pid'))) await new Promise((done) => setImmediate(done));
      vi.advanceTimersByTime(119_999);
      for (let i = 0; i < 50; i++) await new Promise((done) => setImmediate(done));
      expect(settled).toBe(false);
      vi.advanceTimersByTime(1);
      expect(await pending).toMatchObject({ pages: [], missing: [1], error: { code: 'attachment_conversion_timeout' } });
      expectChildGone();
    } finally {
      vi.useRealTimers();
    }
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

describe('글 층 자식이 낸 읽을 쪽 자리', () => {
  /** 글 층 자식의 결과 줄을 흉내낸다. 자리가 맞으면 쪽 글자 읽기까지 같은 가짜 자식이 답한다 */
  const convertWith = (result: string) => {
    const childPath = join(jobDir, 'fake-child.mjs');
    writeFileSync(childPath, `const job = JSON.parse(process.argv[2]); const line = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
      if (job.kind === 'pdf') line({ ok: true, text: 'ab', emptyPages: 2, ...(${result}) }); else for (const page of job.pages) line({ page, text: '<' + page + '>' });`);
    return convertAttachment({
      kind: 'pdf', filePath: join(jobDir, 'input'), jobDir, maxChars: 100, childPath, pageOcr: { maxPages: 12, budgetChars: 50 },
    });
  };

  it('자리마다 읽은 글이 들어간다', async () => {
    const out = await convertWith('{ ocrSlots: [{ page: 1, from: 0, at: 0 }, { page: 3, from: 1, at: 1 }] }');
    expect(out).toMatchObject({ text: '<1>a<3>b', ocrPages: { read: 2, missing: 0 } });
  }, 20_000);

  for (const [label, slots] of [
    ['정수가 아닌 쪽', "[{ page: '1', from: 0, at: 0 }]"],
    ['0쪽', '[{ page: 0, from: 0, at: 0 }]'],
    ['50쪽 뒤', '[{ page: 51, from: 0, at: 0 }]'],
    ['같은 쪽 두 번', '[{ page: 1, from: 0, at: 0 }, { page: 1, from: 1, at: 1 }]'],
    ['글 밖의 자리', '[{ page: 1, from: 0, at: 3 }]'],
    ['뒤로 가는 자리', '[{ page: 1, from: 2, at: 2 }, { page: 2, from: 1, at: 1 }]'],
    ['끝보다 뒤인 시작', '[{ page: 1, from: 2, at: 1 }]'],
    ['앞 쪽과 겹치는 구간', '[{ page: 1, from: 0, at: 2 }, { page: 2, from: 1, at: 2 }]'],
    ['시작이 없는 자리', '[{ page: 1, at: 0 }]'],
    ['배열이 아닌 값', "'1'"],
    ['빈 항목', '[null]'],
    ['빈 쪽보다 많은 빈 쪽 자리', '[{ page: 1, from: 0, at: 0 }, { page: 2, from: 1, at: 1 }, { page: 3, from: 2, at: 2 }]'],
  ] as const) {
    it(`${label}은 받지 않는다`, async () => {
      await expect(convertWith(`{ ocrSlots: ${slots} }`)).rejects.toMatchObject({ code: 'attachment_conversion_failed' });
    }, 20_000);
  }

  it('글 층이 짧은 쪽은 글 층 뒤에 줄을 바꿔 보태고 글 층과 겹치는 줄은 버린다', async () => {
    const childPath = join(jobDir, 'fake-child.mjs');
    writeFileSync(childPath, `const job = JSON.parse(process.argv[2]); const line = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
      if (job.kind === 'pdf') line({ ok: true, text: '제목\\n1\\n둘째 쪽', emptyPages: 0, ocrSlots: [{ page: 1, from: 0, at: 4 }] });
      else line({ page: 1, text: '제 목\\n본문 한 줄\\n1' });`);
    const out = await convertAttachment({ kind: 'pdf', filePath: join(jobDir, 'input'), jobDir, maxChars: 100, childPath, pageOcr: { maxPages: 12, budgetChars: 50 } });
    expect(out).toMatchObject({ text: '제목\n1\n본문 한 줄\n둘째 쪽', emptyPages: 0, ocrPages: { read: 1, missing: 0 } });
  }, 20_000);

  it('글 층이 짧은 쪽에서 보탤 줄이 없으면 글은 그대로이고 읽은 쪽으로 센다, 버린 줄 수가 없는 줄은 0 으로 받는다', async () => {
    const childPath = join(jobDir, 'fake-child.mjs');
    writeFileSync(childPath, `const job = JSON.parse(process.argv[2]); const line = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
      if (job.kind === 'pdf') line({ ok: true, text: '제목\\n1\\n둘째 쪽', emptyPages: 0, ocrSlots: [{ page: 1, from: 0, at: 4 }] });
      else line({ page: 1, text: '제목\\n1' });`);
    const out = await convertAttachment({ kind: 'pdf', filePath: join(jobDir, 'input'), jobDir, maxChars: 100, childPath, pageOcr: { maxPages: 12, budgetChars: 50 } });
    expect(out).toMatchObject({ text: '제목\n1\n둘째 쪽', ocrPages: { read: 1, missing: 0 }, ocrDroppedLines: 0 });
  }, 20_000);

  it('자식이 센 버린 줄 수를 쪽마다 더해 결과에 단다', async () => {
    const childPath = join(jobDir, 'fake-child.mjs');
    writeFileSync(childPath, `const job = JSON.parse(process.argv[2]); const line = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
      if (job.kind === 'pdf') line({ ok: true, text: 'ab', emptyPages: 2, ocrSlots: [{ page: 1, from: 0, at: 0 }, { page: 3, from: 1, at: 1 }] });
      else { line({ page: 1, text: '<1>', dropped: 2 }); line({ page: 3, text: '<3>', dropped: 3 }); }`);
    const out = await convertAttachment({ kind: 'pdf', filePath: join(jobDir, 'input'), jobDir, maxChars: 100, childPath, pageOcr: { maxPages: 12, budgetChars: 50 } });
    expect(out).toMatchObject({ text: '<1>a<3>b', ocrPages: { read: 2, missing: 0 }, ocrDroppedLines: 5 });
  }, 20_000);

  it('쪽 글자 읽기를 켜지 않으면 글 층 자식의 일에 새 칸이 없다', async () => {
    const childPath = join(jobDir, 'fake-child.mjs');
    writeFileSync(childPath, "process.stdout.write(JSON.stringify({ ok: true, text: Object.keys(JSON.parse(process.argv[2])).join() + process.execArgv.filter((a) => /worker|addons/.test(a)).join() }) + '\\n');");
    const run = (pageOcr?: { maxPages: number; budgetChars: number }) => convertAttachment({ kind: 'pdf', filePath: join(jobDir, 'input'), jobDir, maxChars: 100, childPath, pageOcr });
    expect((await run()).text).toBe('kind,filePath,maxChars,modules,maxPages');
    expect((await run({ maxPages: 1, budgetChars: 50 })).text).toBe('kind,filePath,maxChars,modules,maxPages,ocrSlots');
  }, 20_000);
});

describe('readPdfPages 의 경계', () => {
  for (const [label, bad] of [
    ['고르지 않은 쪽', "line({ page: 7, text: 'x' })"],
    ['같은 쪽 두 번', "line({ page: 1, text: 'again' })"],
    ['상한을 넘는 글', "line({ page: 2, text: 'x'.repeat(200) })"],
    ['글이 아닌 값', 'line({ page: 2, text: 42 })'],
    ['음수인 버린 줄 수', "line({ page: 2, text: 'x', dropped: -1 })"],
    ['정수가 아닌 버린 줄 수', "line({ page: 2, text: 'x', dropped: 1.5 })"],
    ['상한을 넘는 버린 줄 수', "line({ page: 2, text: 'x', dropped: 10_001 })"],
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

describe('fillOcrSlots 의 글자 예산', () => {
  it('자모로 쪼개진 글 층은 본문처럼 NFC 로 맞춘 글자 수로 센다', async () => {
    const childPath = join(jobDir, 'fake-child.mjs');
    writeFileSync(childPath, "process.stdout.write(JSON.stringify({ page: 2, text: String(JSON.parse(process.argv[2]).maxChars) }) + '\\n');");
    const text = `${'각'.repeat(10).normalize('NFD')}\n`;
    expect(text).toHaveLength(31);
    const out = await fillOcrSlots(
      { text, converter: 'x', emptyPages: 1, ocrSlots: [{ page: 2, from: text.length, at: text.length }], truncated: false },
      { maxPages: 12, budgetChars: 15 },
      input(Buffer.from('%PDF-1.4'), [], { childPath }),
    );
    expect(out).toMatchObject({ text: `${text}4`, ocrPages: { read: 1, missing: 0 }, truncated: false });
  });
});
