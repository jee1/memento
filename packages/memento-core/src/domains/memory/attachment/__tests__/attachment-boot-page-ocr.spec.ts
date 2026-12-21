/** 쪽 글자 읽기를 켰는데 패키지가 모자란 설치의 기동 경고 (#1937 단계 5, spec 20.3) */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mementoConfig } from '../../../../shared/config/index.js';
import { initAttachmentsAtBoot } from '../attachment-boot.js';
import { ATTACHMENT_MODULES_INSTALL_COMMAND } from '../attachment-errors.js';

const resolver = vi.hoisted(() => ({ missing: [] as Array<'image' | 'pdfium'>, calls: 0 }));
vi.mock('../attachment-module-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../attachment-module-resolver.js')>()),
  resolveAttachmentModules: () => {
    resolver.calls++;
    return { image: resolver.missing.includes('image') ? null : {}, pdf: {}, pdfium: resolver.missing.includes('pdfium') ? null : {}, readRoots: [] };
  },
}));

let base: string;
const saved = { ...mementoConfig, dbPath: process.env.DB_PATH };

beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), 'attachment-boot-')));
  mkdirSync(path.join(base, 'inbox'));
  mkdirSync(path.join(base, 'data'));
  process.env.DB_PATH = path.join(base, 'data', 'memory.db');
  Object.assign(mementoConfig, { attachmentsEnabled: true, attachmentInboxDir: path.join(base, 'inbox'), attachmentPdfOcrMaxPages: 12 });
  Object.assign(resolver, { missing: [], calls: 0 });
});

afterEach(() => {
  Object.assign(mementoConfig, {
    attachmentsEnabled: saved.attachmentsEnabled, attachmentInboxDir: saved.attachmentInboxDir, attachmentPdfOcrMaxPages: saved.attachmentPdfOcrMaxPages,
  });
  if (saved.dbPath === undefined) delete process.env.DB_PATH;
  else process.env.DB_PATH = saved.dbPath;
  rmSync(base, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function bootWarnings(): Promise<string[]> {
  const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  await initAttachmentsAtBoot();
  return write.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith('[CONFIG WARN]'));
}

describe('initAttachmentsAtBoot 의 쪽 글자 읽기 경고', () => {
  for (const missing of ['pdfium', 'image'] as const) {
    it(`켰는데 ${missing} 쪽 패키지가 없으면 설정 이름과 설치 명령을 한 줄로 알린다`, async () => {
      resolver.missing = [missing];
      const lines = await bootWarnings();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('MEMENTO_ATTACHMENT_PDF_OCR_MAX_PAGES');
      expect(lines[0]).toContain(ATTACHMENT_MODULES_INSTALL_COMMAND);
      expect(lines[0]).not.toContain(base);
    });
  }

  it('패키지가 있으면 조용하다', async () => {
    expect(await bootWarnings()).toEqual([]);
    expect(resolver.calls).toBe(1);
  });

  it('설정이 0 이거나 첨부가 꺼진 설치는 패키지를 찾지 않는다', async () => {
    resolver.missing = ['pdfium'];
    mementoConfig.attachmentPdfOcrMaxPages = 0;
    expect(await bootWarnings()).toEqual([]);
    Object.assign(mementoConfig, { attachmentPdfOcrMaxPages: 12, attachmentsEnabled: false });
    expect(await bootWarnings()).toEqual([]);
    expect(resolver.calls).toBe(0);
  });
});
