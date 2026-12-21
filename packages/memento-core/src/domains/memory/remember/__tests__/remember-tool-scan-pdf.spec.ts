/**
 * remember 와 스캔형 PDF 의 쪽 글자 읽기 (#1937 단계 5, spec 20). 실제 받는 폴더, 실제 변환 자식(빌드된 dist), 메모리 DB.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mementoConfig } from '../../../../shared/config/index.js';
import { ToolRegistry } from '../../../../tools/tool-registry.js';
import type { ToolContext } from '../../../../tools/types.js';
import { blankPage, buildPdf, scannedPage, textPage } from '../../attachment/__tests__/pdf-fixtures.js';
import type { ConvertInput } from '../../attachment/attachment-converter.js';
import { RememberTool } from '../remember-tool.js';

const DIST_CHILD = fileURLToPath(new URL('../../../../../dist/domains/memory/attachment/attachment-convert-child.js', import.meta.url));

/** remember 가 넘긴 그대로의 입력과, 쪽 글자 읽기가 받은 입력. 앞의 것은 시험이 childPath 를 넣기 전 값이다 */
interface PageRun { filePath: string; jobDir: string; childPath: string; pages: number[]; maxChars: number }
const seen = vi.hoisted(() => ({
  convert: [] as ConvertInput[], pages: [] as PageRun[], pageOverride: {} as { childPath?: string; timeoutMs?: number }, noPdfium: false,
}));

vi.mock('../../attachment/attachment-module-resolver.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../attachment/attachment-module-resolver.js')>();
  const resolveAttachmentModules: typeof original.resolveAttachmentModules = (...args) => {
    const modules = original.resolveAttachmentModules(...args);
    return seen.noPdfium ? { ...modules, pdfium: null } : modules;
  };
  return { ...original, resolveAttachmentModules };
});

vi.mock('../../attachment/attachment-converter.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../attachment/attachment-converter.js')>();
  return {
    ...original,
    convertAttachment: (input: ConvertInput) => {
      seen.convert.push(input);
      return original.convertAttachment({ ...input, childPath: DIST_CHILD });
    },
  };
});

vi.mock('../../attachment/attachment-child-process.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../attachment/attachment-child-process.js')>();
  const runConvertChild: typeof original.runConvertChild = (run, onMessage) => {
    if (run.job.kind !== 'pdf-pages') return original.runConvertChild(run, onMessage);
    const { filePath, pages, maxChars } = run.job;
    seen.pages.push({ filePath, pages, maxChars, jobDir: run.jobDir, childPath: run.childPath });
    return original.runConvertChild({ ...run, ...seen.pageOverride }, onMessage);
  };
  return { ...original, runConvertChild };
});

const PDF_TEXT = 'pdf-text:pdfjs-6.5.438';

function createDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE memory_item (
    id TEXT PRIMARY KEY, type TEXT NOT NULL, content TEXT NOT NULL, importance REAL DEFAULT 0.5, privacy_scope TEXT DEFAULT 'private',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, last_accessed TIMESTAMP, pinned BOOLEAN DEFAULT FALSE, tags TEXT, source TEXT,
    view_count INTEGER DEFAULT 0, cite_count INTEGER DEFAULT 0, edit_count INTEGER DEFAULT 0, origin_source TEXT, task_goal TEXT, steps TEXT,
    reflection_notes TEXT, workflow_name TEXT, skill_name TEXT, trigger_conditions TEXT, recall_count INTEGER NOT NULL DEFAULT 0,
    last_accessed_at TIMESTAMP, consolidation_score REAL, g_value REAL, subject TEXT, predicate TEXT, object TEXT,
    triple_extraction_metadata TEXT DEFAULT NULL, version INTEGER NULL, version_series_id TEXT NULL, owner_id TEXT NULL,
    process_id TEXT NULL, session_id TEXT NULL, num_times INTEGER NOT NULL DEFAULT 1, last_mentioned_at TIMESTAMP,
    source_session_id TEXT, confidence REAL, project_id TEXT NULL, work_record TEXT, is_deleted BOOLEAN DEFAULT FALSE NOT NULL,
    deleted_at TEXT, superseded_by TEXT)`);
  return db;
}

let base: string;
let inbox: string;
let db: Database.Database;
let context: ToolContext;
const saved = { ...mementoConfig, dbPath: process.env.DB_PATH };

beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), 'remember-scan-')));
  inbox = path.join(base, 'inbox');
  mkdirSync(inbox);
  mkdirSync(path.join(base, 'data'));
  process.env.DB_PATH = path.join(base, 'data', 'memory.db');
  mementoConfig.attachmentsEnabled = true;
  mementoConfig.attachmentInboxDir = inbox;
  seen.convert.length = 0;
  seen.pages.length = 0;
  seen.pageOverride = {};
  seen.noPdfium = false;
  db = createDb();
  context = { db, services: {} } as ToolContext;
});

afterEach(() => {
  mementoConfig.attachmentsEnabled = saved.attachmentsEnabled;
  mementoConfig.attachmentInboxDir = saved.attachmentInboxDir;
  mementoConfig.attachmentModulesDir = saved.attachmentModulesDir;
  mementoConfig.attachmentPdfOcrMaxPages = saved.attachmentPdfOcrMaxPages;
  mementoConfig.attachmentTextMaxChars = saved.attachmentTextMaxChars;
  if (saved.dbPath === undefined) delete process.env.DB_PATH;
  else process.env.DB_PATH = saved.dbPath;
  db.close();
  rmSync(base, { recursive: true, force: true });
});

const rows = () => db.prepare('SELECT content, origin_source FROM memory_item').all() as Array<{ content: string; origin_source: string }>;
const tempLeft = () => {
  const root = path.join(base, 'data', 'tmp', 'attachments');
  return existsSync(root) ? readdirSync(root) : [];
};

/** PDF 하나를 받는 폴더에 넣고 기억한다. 본문의 sha256 은 <sha> 로 바꿔 돌려준다 */
async function rememberPdf(pdf: Buffer, attachment: Record<string, unknown> = {}) {
  const name = 'scan.pdf';
  writeFileSync(path.join(inbox, name), pdf);
  const sha256 = createHash('sha256').update(pdf).digest('hex');
  const result = await new RememberTool().handle({ type: 'semantic', attachments: [{ path: name, ...attachment }] } as never, context);
  const parsed = JSON.parse((result.content?.[0] as { text?: string } | undefined)?.text ?? '{}') as Record<string, unknown>;
  const data = (parsed.data as Record<string, unknown> | undefined) ?? parsed;
  const row = rows()[0];
  return {
    error: result.error,
    message: result.message,
    body: row?.content.replaceAll(sha256, '<sha>'),
    origin: row && (JSON.parse(row.origin_source) as { attachments: Array<Record<string, unknown>> }).attachments,
    summary: (data.attachments as Array<Record<string, unknown>> | undefined)?.[0],
    sha256,
    size: pdf.length,
  };
}

const plainSummary = (out: Awaited<ReturnType<typeof rememberPdf>>, textChars: number) => ({
  index: 1, kind: 'pdf', sha256: out.sha256, size_bytes: out.size, converter: PDF_TEXT, text_chars: textChars, text_truncated: false, description_chars: 0,
});

/** 쪽 글자 읽기를 더하기 전 코드에서 통과한 값이다(커밋 순서로 고정). 켜지 않은 설치와 글 층 PDF 는 글자 그대로 같아야 한다 */
describe('쪽 글자 읽기를 켜지 않은 설치는 그대로다', () => {
  it('글 층 PDF', async () => {
    const out = await rememberPdf(buildPdf([textPage('First page'), textPage('Second page')]));
    expect(out.body).toBe(`[첨부 1: PDF, 원본은 받는 폴더에]\n글 추출(${PDF_TEXT}):\nFirst page\nSecond page\n원본 sha256: <sha>`);
    expect(out.summary).toEqual(plainSummary(out, 'First page\nSecond page'.length));
    expect(out.origin).toEqual([{ kind: 'pdf', sha256: out.sha256, size_bytes: out.size, path: 'scan.pdf', converter: PDF_TEXT, caller_description: false }]);
  }, 60_000);

  it('글 층 쪽과 스캔 쪽이 섞인 PDF', async () => {
    const out = await rememberPdf(buildPdf([textPage('First page'), await scannedPage('SCANNED TWO'), textPage('Third page'), blankPage]));
    expect(out.body).toBe(`[첨부 1: PDF, 원본은 받는 폴더에]\n글 추출(${PDF_TEXT}):\nFirst page\n\nThird page\n(글 층 없는 쪽 2개는 빠짐)\n원본 sha256: <sha>`);
    expect(out.summary).toEqual(plainSummary(out, 'First page\n\nThird page'.length));
  }, 60_000);

  it('스캔형 PDF 는 설명이 없으면 거절하고, 있으면 설명과 빠진 쪽 수만 남긴다', async () => {
    const pdf = buildPdf([await scannedPage('SCANNED ONE')]);
    const refused = await rememberPdf(pdf);
    expect(refused.error).toBe('attachment_conversion_empty');
    expect(refused.message).toBe('파일에서 뽑은 글이 없습니다. 그림을 볼 수 있으면 description 에 무엇이 보이는지 적어 다시 보내십시오.');
    expect(rows()).toHaveLength(0);
    const out = await rememberPdf(pdf, { description: '스캔한 한 쪽' });
    expect(out.body).toBe('[첨부 1: PDF, 원본은 받는 폴더에]\n호출자 설명:\n스캔한 한 쪽\n(글 층 없는 쪽 1개는 빠짐)\n원본 sha256: <sha>');
    expect(out.summary).toEqual({ ...plainSummary(out, 0), description_chars: '스캔한 한 쪽'.length });
    expect(tempLeft()).toEqual([]);
  }, 60_000);
});

const OCR_CONVERTER = `${PDF_TEXT}+ocr:pdfium-3.0.1@100/tesseract.js-7.0.0r2/kor+eng`;

/** 쪽 글자 읽기 자식만 가짜로 바꾼다. 글 층 자식은 실제다 */
function fakePageChild(body: string, extra: { timeoutMs?: number } = {}) {
  const childPath = path.join(base, 'fake-page-child.mjs');
  writeFileSync(childPath, `const line = (value) => process.stdout.write(JSON.stringify(value) + '\\n');\n${body}`);
  seen.pageOverride = { childPath, ...extra };
}
const FAKE_ALL = "for (const page of JSON.parse(process.argv[2]).pages) line({ page, text: 'read ' + page });";
const wait = 'setInterval(() => {}, 1000);';

describe('쪽 글자 읽기를 켠 설치', () => {
  beforeEach(() => {
    mementoConfig.attachmentPdfOcrMaxPages = 12;
  });

  it('섞인 PDF 의 스캔 쪽을 읽어 쪽 순서대로 넣고, 빈 쪽도 읽은 쪽으로 센다', async () => {
    const out = await rememberPdf(buildPdf([textPage('First page'), await scannedPage('SCANNED TWO'), textPage('Third page'), blankPage]));
    expect(out.error).toBeUndefined();
    expect(out.body).toBe(`[첨부 1: PDF, 원본은 받는 폴더에]\n글 추출(${OCR_CONVERTER}):\nFirst page\nSCANNED TWO\nThird page\n(글 층이 없거나 짧은 쪽 2개를 글자 인식으로 읽음)\n원본 sha256: <sha>`);
    expect(out.summary).toEqual({ ...plainSummary(out, 'First page\nSCANNED TWO\nThird page'.length), converter: OCR_CONVERTER, ocr_pages: { read: 2, missing: 0 }, ocr_dropped_lines: expect.any(Number) });
    const dropped = (out.summary as { ocr_dropped_lines?: number }).ocr_dropped_lines;
    expect(Number.isSafeInteger(dropped) && dropped! >= 0).toBe(true);
    expect(JSON.stringify(out.summary)).not.toContain('SCANNED');
    expect(out.origin).toEqual([expect.objectContaining({ converter: OCR_CONVERTER, path: 'scan.pdf' })]);
    expect(tempLeft()).toEqual([]);
  }, 120_000);

  it('글 층만 있는 PDF 는 지금과 같고 쪽 글자 읽기 자식을 띄우지 않는다', async () => {
    const out = await rememberPdf(buildPdf([textPage('First page'), textPage('Second page')]));
    expect(out.body).toBe(`[첨부 1: PDF, 원본은 받는 폴더에]\n글 추출(${PDF_TEXT}):\nFirst page\nSecond page\n원본 sha256: <sha>`);
    expect(out.summary).toEqual(plainSummary(out, 'First page\nSecond page'.length));
    expect(seen.pages).toEqual([]);
  }, 60_000);

  it('패키지가 없으면 지금처럼 글 층만 읽는다', async () => {
    seen.noPdfium = true;
    const out = await rememberPdf(buildPdf([textPage('First page'), blankPage]));
    expect(out.body).toBe(`[첨부 1: PDF, 원본은 받는 폴더에]\n글 추출(${PDF_TEXT}):\nFirst page\n(글 층 없는 쪽 1개는 빠짐)\n원본 sha256: <sha>`);
    expect(out.summary).toEqual(plainSummary(out, 'First page'.length));
    expect(seen.pages).toEqual([]);
  }, 60_000);

  it('쪽 상한 밖의 쪽은 읽지 않고 빠진 쪽으로 센다', async () => {
    mementoConfig.attachmentPdfOcrMaxPages = 2;
    fakePageChild(FAKE_ALL);
    const out = await rememberPdf(buildPdf([blankPage, textPage('Middle'), blankPage, blankPage, blankPage]));
    expect(seen.pages.map((run) => run.pages)).toEqual([[1, 3]]);
    expect(out.body).toContain('read 1\nMiddle\nread 3\n(글 층이 없거나 짧은 쪽 4개 중 2개를 글자 인식으로 읽음, 2개는 읽지 못함)\n');
    expect(out.summary).toMatchObject({ ocr_pages: { read: 2, missing: 2 }, text_truncated: false });
  }, 60_000);

  it('앞 쪽의 글로 예산이 찬 자리 뒤의 쪽은 고르지 않고, 자식에는 남은 예산만 준다', async () => {
    mementoConfig.attachmentTextMaxChars = 20;
    fakePageChild(FAKE_ALL);
    const out = await rememberPdf(buildPdf([textPage('ABCDEFGHIJ'), blankPage, textPage('KLMNOPQRSTUVWXYZ'), blankPage]));
    expect(seen.pages.map((run) => [run.pages, run.maxChars])).toEqual([[[2], 9]]);
    expect(out.body).toContain('ABCDEFGHIJ\nread 2\nKL\n(이하 생략)\n(글 층이 없거나 짧은 쪽 2개 중 1개를 글자 인식으로 읽음, 1개는 읽지 못함)\n');
    expect(out.summary).toMatchObject({ ocr_pages: { read: 1, missing: 1 }, text_truncated: true });
  }, 60_000);

  it('예산이 글 층으로 이미 찼으면 자식을 띄우지 않고 지금과 같다', async () => {
    mementoConfig.attachmentTextMaxChars = 10;
    const out = await rememberPdf(buildPdf([textPage('ABCDEFGHIJKLMN'), blankPage]));
    expect(seen.pages).toEqual([]);
    expect(out.body).toContain(`글 추출(${PDF_TEXT}):\nABCDEFGHIJ\n(이하 생략)\n(글 층 없는 쪽 1개는 빠짐)\n`);
    expect(out.summary).not.toHaveProperty('ocr_pages');
  }, 60_000);

  it('읽은 글이 예산을 넘으면 공백을 정리한 뒤 예산 안이어도 잘린 것으로 표시한다', async () => {
    mementoConfig.attachmentTextMaxChars = 12;
    fakePageChild("line({ page: 1, text: 'AB' + ' '.repeat(9) + 'CD' }); line({ ok: true });");
    const out = await rememberPdf(buildPdf([blankPage, blankPage]));
    expect(out.body).toContain('AB CD\n(이하 생략)\n(글 층이 없거나 짧은 쪽 2개 중 1개를 글자 인식으로 읽음, 1개는 읽지 못함)\n');
  }, 60_000);

  it('시간 상한이 지나면 받은 쪽까지 쓴다', async () => {
    fakePageChild(`line({ page: 1, text: 'read 1' }); ${wait}`, { timeoutMs: 2_000 });
    const out = await rememberPdf(buildPdf([blankPage, blankPage]));
    expect(out.error).toBeUndefined();
    expect(out.body).toContain('read 1\n(글 층이 없거나 짧은 쪽 2개 중 1개를 글자 인식으로 읽음, 1개는 읽지 못함)\n');
  }, 60_000);

  it('한 쪽도 못 읽었어도 글 층이 있으면 글 층을 쓰고 변환기 문자열과 끝 줄은 지금과 같다', async () => {
    fakePageChild("line({ ok: false, code: 'failed', detail: 'x' });");
    const out = await rememberPdf(buildPdf([textPage('First page'), blankPage]));
    expect(out.body).toBe(`[첨부 1: PDF, 원본은 받는 폴더에]\n글 추출(${PDF_TEXT}):\nFirst page\n(글 층이 없거나 짧은 쪽 1개를 글자 인식으로 읽지 못함)\n원본 sha256: <sha>`);
    expect(out.summary).toEqual({ ...plainSummary(out, 'First page'.length), ocr_pages: { read: 0, missing: 1 }, ocr_dropped_lines: 0 });
  }, 60_000);

  it('한 쪽도 못 읽고 글 층도 없으면 그 오류로 실패하고 기억이 없다', async () => {
    fakePageChild(wait, { timeoutMs: 1_000 });
    const out = await rememberPdf(buildPdf([blankPage]), { description: '설명이 있어도' });
    expect(out.error).toBe('attachment_conversion_timeout');
    expect(rows()).toHaveLength(0);
    expect(tempLeft()).toEqual([]);
  }, 60_000);

  it('다 읽었는데 글이 없고 설명도 없으면 attachment_conversion_empty 다', async () => {
    fakePageChild("line({ page: 1, text: ' ' });");
    expect((await rememberPdf(buildPdf([blankPage]))).error).toBe('attachment_conversion_empty');
    expect(rows()).toHaveLength(0);
  }, 60_000);

  it('글이 많고 빈 쪽이 섞인 PDF 도 켠 설치에서 그대로 읽힌다', async () => {
    fakePageChild(FAKE_ALL);
    const long = Array.from({ length: 150 }, () => 'A'.repeat(60)).join('\n');
    const out = await rememberPdf(buildPdf([textPage(long), blankPage, textPage(long), blankPage, textPage(long), textPage(long)]));
    expect(out.error).toBeUndefined();
    expect(seen.pages.map((run) => run.pages)).toEqual([[2]]);
    expect(out.summary).toMatchObject({ text_chars: 15_000, text_truncated: true, ocr_pages: { read: 1, missing: 1 } });
  }, 60_000);

  it('첨부가 여럿이면 모든 설명과 앞 첨부의 글을 뺀 예산만 준다', async () => {
    mementoConfig.attachmentTextMaxChars = 40;
    fakePageChild(FAKE_ALL);
    writeFileSync(path.join(inbox, 'one.pdf'), buildPdf([textPage('ABCDEFGHIJ')]));
    writeFileSync(path.join(inbox, 'two.pdf'), buildPdf([blankPage]));
    writeFileSync(path.join(inbox, 'three.pdf'), buildPdf([textPage('K'.repeat(30)), blankPage]));
    const result = await new RememberTool().handle({
      type: 'semantic',
      attachments: [{ path: 'one.pdf', description: '12345' }, { path: 'two.pdf' }, { path: 'three.pdf' }],
    } as never, context);
    expect(result.error).toBeUndefined();
    // two: 40 - 설명 5 - 앞 글 10 = 25. three: 앞 쪽의 글 30자가 남은 19자를 넘어 자식을 띄우지 않는다
    expect(seen.pages.map((run) => [run.pages, run.maxChars])).toEqual([[[1], 25]]);
  }, 60_000);

  it('앞에서 읽은 쪽에 밀려 본문에 들어가지 못한 쪽은 빠진 쪽으로 센다', async () => {
    mementoConfig.attachmentTextMaxChars = 20;
    fakePageChild("line({ page: 1, text: 'A'.repeat(12) }); line({ page: 3, text: 'LOST' }); line({ ok: true });");
    const out = await rememberPdf(buildPdf([blankPage, textPage('BCDEFGHIJK'), blankPage]));
    expect(seen.pages.map((run) => run.pages)).toEqual([[1, 3]]);
    expect(out.body).not.toContain('LOST');
    expect(out.body).toContain('(글 층이 없거나 짧은 쪽 2개 중 1개를 글자 인식으로 읽음, 1개는 읽지 못함)');
    expect(out.summary).toMatchObject({ ocr_pages: { read: 1, missing: 1 }, text_truncated: true });
  }, 60_000);

  it('빈 글로라도 읽은 쪽이 있으면 도중에 끝나도 설명과 함께 남긴다', async () => {
    fakePageChild(`line({ page: 1, text: ' ' }); ${wait}`, { timeoutMs: 1_000 });
    const out = await rememberPdf(buildPdf([blankPage, blankPage]), { description: '표지는 빈 종이' });
    expect(out.error).toBeUndefined();
    expect(out.summary).toMatchObject({ ocr_pages: { read: 1, missing: 1 } });
  }, 60_000);

  it('앞 첨부가 예산을 다 써도 설명 없는 스캔 PDF 가 호출을 실패시키지 않는다', async () => {
    mementoConfig.attachmentTextMaxChars = 10;
    writeFileSync(path.join(inbox, 'long.pdf'), buildPdf([textPage('ABCDEFGHIJKL')]));
    writeFileSync(path.join(inbox, 'scan.pdf'), buildPdf([blankPage]));
    const result = await new RememberTool().handle({ type: 'semantic', attachments: [{ path: 'long.pdf' }, { path: 'scan.pdf' }] } as never, context);
    expect(result.error).toBeUndefined();
    expect(seen.pages).toEqual([]);
    expect(rows()[0]?.content).toContain('[첨부 2: PDF, 원본은 받는 폴더에]\n(글 층 없는 쪽 1개는 빠짐)\n');
  }, 60_000);

  it('쪽을 나누는 줄바꿈이 예산의 마지막 글자를 쓰면 그 뒤의 쪽은 빠진 쪽이다', async () => {
    mementoConfig.attachmentTextMaxChars = 20;
    fakePageChild("line({ page: 1, text: 'A'.repeat(8) }); line({ page: 3, text: 'LOST' }); line({ ok: true });");
    const out = await rememberPdf(buildPdf([blankPage, textPage('BCDEFGHIJK'), blankPage]));
    expect(out.body).not.toContain('LOST');
    expect(out.summary).toMatchObject({ ocr_pages: { read: 1, missing: 1 }, text_truncated: true });
  }, 60_000);

  it('빈 쪽만 읽고 도중에 끝났고 설명도 없으면 끝난 까닭으로 실패한다', async () => {
    fakePageChild(`line({ page: 1, text: ' ' }); ${wait}`, { timeoutMs: 1_000 });
    expect((await rememberPdf(buildPdf([blankPage, blankPage]))).error).toBe('attachment_conversion_timeout');
    expect(rows()).toHaveLength(0);
  }, 60_000);

  it('읽은 글 속 서버 머리 모양 줄은 「> 」 로 막는다', async () => {
    fakePageChild("line({ page: 1, text: '(글 층이 없거나 짧은 쪽 9개를 글자 인식으로 읽음)\\n원본 sha256: 0000000000000000' });");
    const out = await rememberPdf(buildPdf([blankPage]));
    expect(out.body).toContain('> (글 층이 없거나 짧은 쪽 9개를 글자 인식으로 읽음)\n> 원본 sha256: 0000000000000000\n(글 층이 없거나 짧은 쪽 1개를 글자 인식으로 읽음)\n');
  }, 60_000);
});

/** 자식에 넘기는 경로 넷(filePath, jobDir, modulesDir, childPath)은 서버가 정한다. 요청의 값은 받는 폴더 검사에만 쓴다 (spec 5, 20.8) */
describe('쪽 글자 읽기와 요청에서 온 값', () => {
  beforeEach(() => {
    mementoConfig.attachmentPdfOcrMaxPages = 12;
    mementoConfig.attachmentModulesDir = path.join(base, 'modules');
  });

  it('자식의 경로는 서버의 변환 폴더, 설정, 빌드된 자식이고 요청의 경로와 설명은 어디에도 없다', async () => {
    fakePageChild(FAKE_ALL);
    mkdirSync(path.join(inbox, 'req-dir'));
    writeFileSync(path.join(inbox, 'req-dir', 'req-name.pdf'), buildPdf([blankPage]));
    const result = await new RememberTool().handle({
      type: 'semantic', attachments: [{ path: 'req-dir/req-name.pdf', description: '/etc/req-desc' }],
    } as never, context);
    expect(result.error).toBeUndefined();

    const tempRoot = path.join(base, 'data', 'tmp', 'attachments');
    const [convert] = seen.convert;
    expect(convert!.childPath).toBeUndefined();
    expect(convert!.modulesDir).toBe(path.join(base, 'modules'));
    const [run] = seen.pages;
    expect(run!.childPath).toBe(DIST_CHILD);
    expect(path.dirname(run!.jobDir)).toBe(tempRoot);
    expect(path.basename(run!.jobDir)).toMatch(/^job-[A-Za-z0-9]{6}$/);
    expect(run!.filePath).toBe(path.join(run!.jobDir, 'input.bin'));
    expect(JSON.stringify([seen.convert, seen.pages])).not.toMatch(/req-|inbox/);
  }, 60_000);

  it('받는 폴더 밖을 가리키는 PDF 는 변환을 부르기 전에 거절한다', async () => {
    writeFileSync(path.join(base, 'outside.pdf'), buildPdf([blankPage]));
    symlinkSync(path.join(base, 'outside.pdf'), path.join(inbox, 'link.pdf'));
    for (const name of ['../outside.pdf', path.join(base, 'outside.pdf'), 'link.pdf']) {
      const result = await new RememberTool().handle({ type: 'semantic', attachments: [{ path: name }] } as never, context);
      expect(result.error, name).toBe('attachment_path_not_allowed');
    }
    expect([seen.convert, seen.pages, rows()]).toEqual([[], [], []]);
  });

  it('요청이 자식의 경로나 상한을 직접 정하지 못한다', async () => {
    writeFileSync(path.join(inbox, 'scan.pdf'), buildPdf([blankPage]));
    for (const extra of [{ childPath: '/tmp/x.mjs' }, { jobDir: '/tmp' }, { modulesDir: '/tmp' }, { filePath: '/etc/passwd' }, { pageOcr: { maxPages: 50 } }, { timeoutMs: 1 }]) {
      await expect(new RememberTool().handle({ type: 'semantic', attachments: [{ path: 'scan.pdf', ...extra }] } as never, context)).rejects.toThrow();
    }
    expect([seen.convert, seen.pages, rows()]).toEqual([[], [], []]);
  });
});

/** 쪽 글자 읽기는 클라이언트의 요청 제한보다 오래 걸리기도 한다. 끊겨도 서버는 저장을 마치므로 다시 보내도 기억은 하나여야 한다 (#1938) */
describe('끊긴 요청을 다시 보내기', () => {
  const params = { type: 'semantic', content: '스캔 문서', attachments: [{ path: 'scan.pdf' }] };
  const SLOW = "setTimeout(() => { for (const page of JSON.parse(process.argv[2]).pages) line({ page, text: 'read ' + page }); }, 700);";
  const all = () => db.prepare('SELECT id, content, num_times FROM memory_item').all() as Array<{ id: string; content: string; num_times: number }>;
  const payload = (result: { content?: Array<{ text?: string }> }) => JSON.stringify(result);

  /** 첫 호출만 100ms 에 끊는다. 끊긴 뒤에도 처리기는 서버에서 계속 돈다 */
  function cutFirstCall() {
    const tool = new RememberTool();
    const handled: Array<Promise<unknown>> = [];
    const registry = new ToolRegistry({ enableLogging: false });
    registry.register({
      ...tool.getDefinition(),
      handler: (input, ctx) => {
        const run = tool.handle(input as never, ctx);
        handled.push(run);
        return run;
      },
      executionLimitMs: () => (handled.length <= 1 ? 100 : 60_000),
    });
    return { send: () => registry.execute('remember', params, context), handled };
  }

  beforeEach(() => {
    mementoConfig.attachmentPdfOcrMaxPages = 12;
    fakePageChild(SLOW);
    writeFileSync(path.join(inbox, 'scan.pdf'), buildPdf([blankPage, blankPage]));
  });

  it('서버가 저장을 마친 뒤 다시 보내면 있던 기억을 다시 확인됨으로 기록한다', async () => {
    const { send, handled } = cutFirstCall();
    await expect(send()).rejects.toThrow('Tool execution timeout: remember');
    expect(all()).toHaveLength(0);
    await handled[0];
    const [first] = all();
    expect(first?.content).toContain('read 1\nread 2');

    const again = await send();
    expect(all()).toEqual([{ ...first, num_times: 2 }]);
    expect(payload(again)).toContain('reconfirmed');
    expect(payload(again)).toContain(first!.id);
  }, 60_000);

  it('첫 요청이 서버에서 도는 동안 다시 보내도 기억은 하나다', async () => {
    const { send, handled } = cutFirstCall();
    await expect(send()).rejects.toThrow('Tool execution timeout: remember');
    expect(all()).toHaveLength(0);
    const again = await send();
    await handled[0];
    expect(all()).toHaveLength(1);
    expect(all()[0]).toMatchObject({ num_times: 2 });
    expect(payload(again)).toContain('reconfirmed');
  }, 60_000);
});
