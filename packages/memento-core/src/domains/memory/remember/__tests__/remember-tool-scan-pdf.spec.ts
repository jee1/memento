/**
 * remember 와 스캔형 PDF 의 쪽 글자 읽기 (#1937 단계 5, spec 20). 실제 받는 폴더, 실제 변환 자식(빌드된 dist), 메모리 DB.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mementoConfig } from '../../../../shared/config/index.js';
import type { ToolContext } from '../../../../tools/types.js';
import { blankPage, buildPdf, scannedPage, textPage } from '../../attachment/__tests__/pdf-fixtures.js';
import { RememberTool } from '../remember-tool.js';

const DIST_CHILD = fileURLToPath(new URL('../../../../../dist/domains/memory/attachment/attachment-convert-child.js', import.meta.url));

vi.mock('../../attachment/attachment-converter.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../attachment/attachment-converter.js')>();
  return {
    ...original,
    convertAttachment: (input: Parameters<typeof original.convertAttachment>[0]) => original.convertAttachment({ ...input, childPath: DIST_CHILD }),
  };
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
  db = createDb();
  context = { db, services: {} } as ToolContext;
});

afterEach(() => {
  mementoConfig.attachmentsEnabled = saved.attachmentsEnabled;
  mementoConfig.attachmentInboxDir = saved.attachmentInboxDir;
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
