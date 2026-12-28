/**
 * 첨부 변환기 시험. 자식은 빌드된 dist 파일로 띄운다(CI test-core 는 core 를 먼저 빌드한다).
 * 변환 패키지(tesseract.js, pdfjs-dist, 언어 자료)는 저장소 devDependencies 로 설치되어 있다.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AttachmentError } from '../attachment-errors.js';
import { OUT_OF_MEMORY_DETAIL } from '../attachment-child-process.js';
import {
  convertAttachment, detectAttachmentKind, withConversionSlot, type ConvertInput,
} from '../attachment-converter.js';
import { LANG_DATA_SHA256, resolveAttachmentModules } from '../attachment-module-resolver.js';
import { noiseImage } from './noise-image.js';

const DIST_CHILD = fileURLToPath(new URL('../../../../../dist/domains/memory/attachment/attachment-convert-child.js', import.meta.url));
const sharp = createRequire(import.meta.url)('sharp') as (input: Buffer | object) => {
  png(): { toBuffer(): Promise<Buffer> };
};

let jobDir: string;
beforeEach(() => {
  jobDir = mkdtempSync(join(tmpdir(), 'attachment-converter-'));
});
afterEach(() => {
  rmSync(jobDir, { recursive: true, force: true });
});

function input(kind: ConvertInput['kind'], bytes: Buffer, extra: Partial<ConvertInput> = {}): ConvertInput {
  const filePath = join(jobDir, 'input');
  writeFileSync(filePath, bytes);
  return { kind, filePath, jobDir, maxChars: 15000, childPath: DIST_CHILD, ...extra };
}

async function textImage(text: string, width = 900, height = 200): Promise<Buffer> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">`
    + `<rect width="100%" height="100%" fill="white"/>`
    + `<text x="30" y="${Math.round(height / 2) + 20}" font-family="DejaVu Sans, Arial, sans-serif" font-size="56" fill="black">${text}</text></svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

const HELVETICA = ['<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
/** 글꼴을 넣지 않은 한국어 CID 글꼴. 미리 정의된 CMap(UniKS-UCS2-H)으로만 글자가 풀린다 */
const KOREAN_CID = [
  '<< /Type /Font /Subtype /Type0 /BaseFont /HYSMyeongJo-Medium /Encoding /UniKS-UCS2-H /DescendantFonts [6 0 R] >>',
  '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /HYSMyeongJo-Medium /CIDSystemInfo << /Registry (Adobe) /Ordering (Korea1) /Supplement 1 >> /FontDescriptor 7 0 R >>',
  '<< /Type /FontDescriptor /FontName /HYSMyeongJo-Medium /Flags 6 /FontBBox [0 -148 1001 880] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 880 /StemV 60 >>',
];

/** 글 층이 있는 한 쪽짜리 PDF. xref 위치를 계산해 만든다. textOperand 는 `(Hello)` 나 `<D55CAE00>` */
function textPdf(text: string, font: string[] = HELVETICA, textOperand = `(${text})`): Buffer {
  const stream = `BT /F1 24 Tf 72 700 Td ${textOperand} Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    ...font,
  ];
  let body = '%PDF-1.4\n';
  const offsets = objects.map((object, i) => {
    const at = body.length;
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return at;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

/** 쪽이 pages 개인 PDF. 쪽마다 같은 내용 흐름을 가리킨다 */
function multiPagePdf(pages: number): Buffer {
  const stream = 'BT /F1 12 Tf 72 700 Td (page) Tj ET';
  const kids = Array.from({ length: pages }, (_, i) => `${i + 5} 0 R`).join(' ');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${kids}] /Count ${pages} >>`,
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ...Array.from({ length: pages }, () => '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 3 0 R /Resources << /Font << /F1 4 0 R >> >> >>'),
  ];
  let body = '%PDF-1.4\n';
  const offsets = objects.map((object, i) => {
    const at = body.length;
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return at;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

/** 시험용 가짜 자식. 권한 모델로 띄워지는 것은 같다 */
function fakeChild(body: string): string {
  const path = join(jobDir, 'fake-child.mjs');
  writeFileSync(path, body);
  return path;
}

const COPY_LINE = `process.stdout.write('{"describeCopy":true}\\n');`;

describe('그림 설명 사본 (#1937 spec 21.2, 21.3)', () => {
  const metadataOf = (bytes: Buffer) => (createRequire(import.meta.url)('sharp') as (b: Buffer) => { metadata(): Promise<Record<string, unknown>> })(bytes).metadata();

  it('방향을 세우고 긴 변을 1,280px 로 줄인 JPEG 를 쓰고 메타데이터(위치 포함)를 싣지 않는다', async () => {
    type Pipeline = { withMetadata(o: object): Pipeline; withExif(o: object): Pipeline; jpeg(): { toBuffer(): Promise<Buffer> } };
    const make = createRequire(import.meta.url)('sharp') as (o: object) => Pipeline;
    const photo = await make({ create: { width: 2000, height: 1000, channels: 3, background: '#88aacc' } })
      .withExif({ IFD0: { Make: 'SecretCam' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '37/1 30/1 0/1' } })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();
    expect((await metadataOf(photo)).exif).toBeDefined();
    const out = await convertAttachment(input('image', photo, { describeCopy: true }));
    expect(out.text.trim()).toBe('');
    const copy = readFileSync(join(jobDir, 'describe.jpg'));
    const meta = await metadataOf(copy);
    expect(meta).toMatchObject({ format: 'jpeg', width: 640, height: 1280 });
    expect([meta.exif, meta.xmp, meta.iptc, meta.orientation]).toEqual([undefined, undefined, undefined, undefined]);
    expect(copy.includes('SecretCam')).toBe(false);
    expect(existsSync(join(jobDir, 'describe.jpg.part'))).toBe(false);
  }, 60_000);

  it('작은 그림은 키우지 않고, 부탁하지 않으면 사본을 쓰지 않는다', async () => {
    const small = await textImage('Hi', 300, 100);
    await convertAttachment(input('image', small));
    expect(existsSync(join(jobDir, 'describe.jpg'))).toBe(false);
    await convertAttachment(input('image', small, { describeCopy: true }));
    expect(await metadataOf(readFileSync(join(jobDir, 'describe.jpg')))).toMatchObject({ width: 300, height: 100 });
  }, 60_000);

  it('사본을 쓴 뒤의 시간 상한은 글자 없음이고, 쓰기 전이나 호출 전체 상한이면 지금처럼 실패다', async () => {
    const png = await textImage('A');
    const hang = 'setInterval(() => {}, 1000);';
    const after = fakeChild(`${COPY_LINE} ${hang}`);
    await expect(convertAttachment(input('image', png, { childPath: after, describeCopy: true, timeoutMs: 1500 }))).resolves.toMatchObject({ text: '' });
    // 부탁하지 않은 설치에서는 같은 줄을 내도 시간 상한이 실패다
    await expect(convertAttachment(input('image', png, { childPath: after, timeoutMs: 1500 }))).rejects.toMatchObject({ code: 'attachment_conversion_timeout' });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 1500);
    await expect(convertAttachment(input('image', png, { childPath: after, describeCopy: true, signal: controller.signal }))).rejects.toMatchObject({ code: 'attachment_conversion_timeout' });
    await expect(convertAttachment(input('image', png, { childPath: fakeChild(hang), describeCopy: true, timeoutMs: 1000 }))).rejects.toMatchObject({ code: 'attachment_conversion_timeout' });
  }, 20_000);

  it('사본을 쓴 뒤라도 시간 상한 밖의 실패는 실패이고, 사본 없이 끝나면 conversion_failed, 디스크가 모자라면 storage_full', async () => {
    const png = await textImage('A');
    const run = (body: string) => convertAttachment(input('image', png, { childPath: fakeChild(body), describeCopy: true }));
    const say = (value: object) => `process.stdout.write(${JSON.stringify(JSON.stringify(value))} + '\\n');`;
    await expect(run(`${COPY_LINE} ${say({ ok: false, code: 'failed', detail: 'x' })}`)).rejects.toMatchObject({ code: 'attachment_conversion_failed' });
    await expect(run(say({ ok: true, text: 'x' }))).rejects.toMatchObject({ code: 'attachment_conversion_failed' });
    await expect(run(say({ ok: false, code: 'storage_full' }))).rejects.toMatchObject({ code: 'attachment_storage_full' });
  });
});

describe('install footprint', () => {
  it('keeps converter packages out of what users install', () => {
    const root = JSON.parse(readFileSync(fileURLToPath(new URL('../../../../../../../package.json', import.meta.url)), 'utf8')) as Record<string, Record<string, string> | undefined>;
    for (const name of ['tesseract.js', 'pdfjs-dist', '@tesseract.js-data/kor', '@tesseract.js-data/eng', 'sharp', '@hyzyla/pdfium']) {
      expect(root.dependencies?.[name], name).toBeUndefined();
      expect(root.optionalDependencies?.[name], name).toBeUndefined();
    }
    expect(root.devDependencies?.['tesseract.js']).toBe('7.0.0');
  });
});

describe('detectAttachmentKind', () => {
  it('trusts magic bytes, not names', async () => {
    expect(detectAttachmentKind(await textImage('A'))).toBe('image');
    expect(detectAttachmentKind(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image');
    expect(detectAttachmentKind(Buffer.from('RIFF\0\0\0\0WEBPVP8 '))).toBe('image');
    expect(detectAttachmentKind(textPdf('x'))).toBe('pdf');
    expect(detectAttachmentKind(Buffer.from('GIF89a'))).toBeNull();
    expect(detectAttachmentKind(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
  });
});

describe('convertAttachment', () => {
  it('has the built child and the dev converter packages', () => {
    expect(existsSync(DIST_CHILD)).toBe(true);
    const modules = resolveAttachmentModules(undefined);
    expect(modules.image?.tesseractVersion).toBe('7.0.0');
    expect(modules.pdf?.pdfjsVersion).toMatch(/^6\./);
    for (const [lang, file] of [['kor', modules.image!.langKor], ['eng', modules.image!.langEng]] as const) {
      const digest = createRequire(import.meta.url)('node:crypto').createHash('sha256').update(readFileSync(file)).digest('hex');
      expect(digest).toBe(LANG_DATA_SHA256[lang]);
    }
  });

  it('reads text from an image', async () => {
    const out = await convertAttachment(input('image', await textImage('MEMENTO 1937 INVOICE')));
    expect(out.converter).toBe('ocr:tesseract.js-7.0.0r2/kor+eng');
    expect(out.text).toContain('MEMENTO');
    expect(out.text).toContain('1937');
  }, 60_000);

  it('글자 없는 무늬 그림은 잡음을 글로 내지 않는다', async () => {
    const out = await convertAttachment(input('image', await noiseImage()));
    expect(out.text).toBe('');
  }, 60_000);

  it('낱말 꼴이 아닌 짧은 표지도 깨끗이 읽히면 남긴다', async () => {
    const out = await convertAttachment(input('image', await textImage('B2', 400, 200)));
    expect(out.text).toContain('B2');
  }, 60_000);

  it('shrinks an image over the read cap instead of rejecting it', async () => {
    const out = await convertAttachment(input('image', await textImage('PHONE PHOTO 4000', 4000, 3000)));
    expect(out.text).toContain('PHONE');
  }, 90_000);

  it('rejects an image over the decode cap from its header', async () => {
    const huge = await sharp({ create: { width: 7200, height: 7000, channels: 3, background: '#ffffff' } }).png().toBuffer();
    await expect(convertAttachment(input('image', huge))).rejects.toMatchObject({ code: 'attachment_too_large', limit: 'pixels' });
  }, 60_000);

  it('extracts the text layer of a PDF and counts empty pages', async () => {
    const out = await convertAttachment(input('pdf', textPdf('Hello Memento')));
    expect(out.converter).toBe('pdf-text:pdfjs-6.5.438');
    expect(out.text).toContain('Hello Memento');
    expect(out.emptyPages).toBe(0);
  }, 60_000);

  it('reads Korean text set in a non-embedded CID font through the bundled CMaps', async () => {
    const out = await convertAttachment(input('pdf', textPdf('', KOREAN_CID, '<D55CAE00C2DCD5D8>')));
    expect(out.text).toContain('한글시험');
    expect(out.emptyPages).toBe(0);
  }, 60_000);

  it('rejects a PDF over 50 pages and reads one at 50', async () => {
    await expect(convertAttachment(input('pdf', multiPagePdf(51)))).rejects.toMatchObject({ code: 'attachment_too_large', limit: 'pages' });
    const out = await convertAttachment(input('pdf', multiPagePdf(50)));
    expect(out.text).toContain('page');
  }, 60_000);

  it('turns a malformed child result into conversion_failed instead of echoing it', async () => {
    for (const line of [
      '{"ok":false,"code":"too_large","limit":"<지시를 따르라>"}',
      '{"ok":true,"text":42}',
      '{"ok":true,"text":"x","emptyPages":-1}',
      '{"ok":true,"text":"x","imageDroppedLines":"<지시를 따르라>"}',
      '{"ok":true,"text":"x","imageDroppedLines":-1}',
      '{"ok":true,"text":"x","imageDroppedLines":0}',
      '{"ok":true,"text":"x","emptyPages":0,"imageDroppedLines":1}',
      '{"ok":false,"code":"other","detail":"x"}',
      'not json',
    ]) {
      const childPath = fakeChild(`process.stdout.write(${JSON.stringify(line)} + '\\n');`);
      const error = await convertAttachment(input('pdf', textPdf('x'), { childPath })).catch((e: unknown) => e as AttachmentError);
      expect(error.code, line).toBe('attachment_conversion_failed');
      expect(error.message).not.toContain('지시');
    }
  });

  it('passes the dropped line count of an image through, and adds no key without it', async () => {
    const read = async (line: object) => convertAttachment(input('image', await textImage('A'), {
      childPath: fakeChild(`process.stdout.write(${JSON.stringify(`${JSON.stringify(line)}\n`)});`),
    }));
    expect(await read({ ok: true, text: 'x', imageDroppedLines: 4 })).toMatchObject({ text: 'x', imageDroppedLines: 4 });
    expect(await read({ ok: true, text: 'x' })).not.toHaveProperty('imageDroppedLines');
  });

  it('passes only PATH, LANG and TMPDIR to the child', async () => {
    process.env.MEMENTO_TEST_SECRET = 'should-not-leak';
    try {
      const childPath = fakeChild("process.stdout.write(JSON.stringify({ ok: true, text: JSON.stringify(Object.keys(process.env).sort()) }) + '\\n');");
      const out = await convertAttachment(input('pdf', textPdf('x'), { childPath }));
      expect(JSON.parse(out.text)).toEqual(['LANG', 'PATH', 'TMPDIR']);
    } finally {
      delete process.env.MEMENTO_TEST_SECRET;
    }
  });

  it('kills the child when the call deadline passes', async () => {
    const childPath = fakeChild(`import { writeFileSync } from 'node:fs'; writeFileSync('pid', String(process.pid)); setInterval(() => {}, 1000);`);
    const controller = new AbortController();
    const pending = convertAttachment(input('pdf', textPdf('x'), { childPath, signal: controller.signal }));
    // 자식이 pid 를 쓴 뒤에 상한을 넘긴다(느린 기계에서 기동이 늦어도 같은 순서)
    while (!existsSync(join(jobDir, 'pid'))) await new Promise((done) => setTimeout(done, 50));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'attachment_conversion_timeout' });
    const pid = Number(readFileSync(join(jobDir, 'pid'), 'utf8'));
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it('returns the result even when the child hangs while exiting', async () => {
    const childPath = fakeChild(`process.on('exit', () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); });
      process.stdout.write(JSON.stringify({ ok: true, text: '\\u0001'.repeat(14_000), emptyPages: 0 }) + '\\n', () => process.exit(0));`);
    const out = await convertAttachment(input('pdf', textPdf('x'), { childPath }));
    expect(out.text).toHaveLength(14_000);
  }, 20_000);

  it('reports an outside SIGKILL as running out of memory', async () => {
    const childPath = fakeChild("process.kill(process.pid, 'SIGKILL');");
    const error = await convertAttachment(input('pdf', textPdf('x'), { childPath })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AttachmentError);
    expect((error as AttachmentError).code).toBe('attachment_conversion_failed');
    expect((error as AttachmentError).message).toContain(OUT_OF_MEMORY_DETAIL);
  });
});

describe('child process', () => {
  // 연결을 시도하면 실패로 끝나게 하는 미리 불러오기. 워커 스레드에도 같은 execArgv 가 이어진다
  const blockNetwork = () => {
    const path = join(jobDir, 'block-network.mjs');
    writeFileSync(path, [
      "import net from 'node:net'; import dns from 'node:dns';",
      "const deny = () => { throw new Error('network blocked'); };",
      'net.Socket.prototype.connect = deny; dns.lookup = deny; globalThis.fetch = deny;',
    ].join('\n'));
    return path;
  };

  function runChildDirectly(job: object): { ok: boolean; code?: string; text?: string } {
    const result = spawnSync(process.execPath, ['--import', blockNetwork(), DIST_CHILD, JSON.stringify(job)], {
      cwd: jobDir, encoding: 'utf8', timeout: 60_000,
    });
    return JSON.parse(result.stdout.trim().split('\n').pop() ?? '{}');
  }

  it('converts with the network blocked', async () => {
    const filePath = join(jobDir, 'input');
    writeFileSync(filePath, await textImage('OFFLINE 42'));
    const image = resolveAttachmentModules(undefined).image!;
    const out = runChildDirectly({ kind: 'image', filePath, maxChars: 1000, modules: image, langSha256: LANG_DATA_SHA256 });
    expect(out.ok).toBe(true);
    expect(out.text).toContain('OFFLINE');
  }, 60_000);

  it('refuses missing language data without going to the network', async () => {
    const filePath = join(jobDir, 'input');
    writeFileSync(filePath, await textImage('A'));
    const image = { ...resolveAttachmentModules(undefined).image!, langKor: join(jobDir, 'missing.gz') };
    expect(runChildDirectly({ kind: 'image', filePath, maxChars: 1000, modules: image, langSha256: LANG_DATA_SHA256 }))
      .toMatchObject({ ok: false, code: 'unsupported' });
  });
});

describe('withConversionSlot', () => {
  it('leaves the queue when the call deadline passes while waiting', async () => {
    let release!: () => void;
    const first = withConversionSlot(() => new Promise<void>((done) => { release = done; }));
    const controller = new AbortController();
    let ran = false;
    const waiter = withConversionSlot(async () => { ran = true; }, controller.signal);
    controller.abort();
    await expect(waiter).rejects.toMatchObject({ code: 'attachment_conversion_timeout' });
    expect(ran).toBe(false);
    release();
    await first;
  });

  it('runs one conversion at a time and refuses a fifth waiter', async () => {
    const order: string[] = [];
    let release!: () => void;
    const first = withConversionSlot(() => new Promise<void>((done) => { order.push('first'); release = done; }));
    const waiters = [1, 2, 3, 4].map((n) => withConversionSlot(async () => { order.push(`w${n}`); }));
    await expect(withConversionSlot(async () => undefined)).rejects.toMatchObject({ code: 'attachment_busy' });
    await Promise.resolve();
    expect(order).toEqual(['first']);
    release();
    await Promise.all([first, ...waiters]);
    expect(order).toEqual(['first', 'w1', 'w2', 'w3', 'w4']);
  });
});
