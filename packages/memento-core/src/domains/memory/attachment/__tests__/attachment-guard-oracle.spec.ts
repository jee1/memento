/**
 * 받는 폴더 밖의 있고 없음과 권한이 응답 코드로 새지 않는지, 기동 뒤 바뀐 받는 폴더도 같은 검사를 받는지 (#1937 사전 리뷰).
 */
import { chmodSync, mkdirSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AttachmentError, AttachmentInboxUnsafeError } from '../attachment-errors.js';
import { assertAttachmentInboxSafe, openInboxAttachment, probeInboxFile } from '../attachment-path-guard.js';
import { createSandbox, put, type Sandbox } from './test-attachment-fs.js';

let sb: Sandbox;
let savedDbPath: string | undefined;
beforeEach(() => {
  sb = createSandbox();
  savedDbPath = process.env.DB_PATH;
  process.env.DB_PATH = path.join(sb.base, 'data', 'memory.db');
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});
afterEach(() => {
  if (savedDbPath === undefined) delete process.env.DB_PATH;
  else process.env.DB_PATH = savedDbPath;
  vi.restoreAllMocks();
  chmodSync(sb.outside, 0o755);
  sb.cleanup();
});

async function codeOf(rawPath: string, root = sb.inbox): Promise<string> {
  try {
    const opened = await openInboxAttachment(rawPath, { root });
    await opened.handle.close();
    return 'opened';
  } catch (error) {
    expect(error).toBeInstanceOf(AttachmentError);
    return (error as AttachmentError).code;
  }
}

describe('링크 너머 밖은 한 가지 코드', () => {
  it('밖을 가리키는 링크는 끝이 있든 없든 path_not_allowed', async () => {
    put(path.join(sb.outside, 'exists', 'f.txt'));
    symlinkSync(path.join(sb.outside, 'exists'), path.join(sb.inbox, 'l1'));
    symlinkSync(path.join(sb.outside, 'nope'), path.join(sb.inbox, 'l2'));
    for (const raw of ['l1/zz.txt', 'l2/zz.txt', 'l1/x/y.txt', 'l2/x/y.txt', 'l1/f.txt']) {
      expect(await codeOf(raw), raw).toBe('attachment_path_not_allowed');
    }
  });

  it('밖의 잠긴 폴더 너머도 unreadable 이 아니라 path_not_allowed', async () => {
    mkdirSync(path.join(sb.outside, 'locked', 'b'), { recursive: true });
    chmodSync(path.join(sb.outside, 'locked'), 0o000);
    symlinkSync(path.join(sb.outside, 'locked'), path.join(sb.inbox, 'link'));
    try {
      expect(await codeOf('link/b/c')).toBe('attachment_path_not_allowed');
      expect(await codeOf('link/zz/c')).toBe('attachment_path_not_allowed');
    } finally {
      chmodSync(path.join(sb.outside, 'locked'), 0o755);
    }
  });

  it('받는 폴더 안을 가리키는 링크는 따라간다', async () => {
    put(path.join(sb.inbox, 'real', 'f.txt'));
    symlinkSync(path.join(sb.inbox, 'real'), path.join(sb.inbox, 'alias'));
    expect(await codeOf('alias/f.txt')).toBe('opened');
    expect(await codeOf('alias/none.txt')).toBe('attachment_not_found');
  });

  it('조회 상태도 링크 너머 밖은 missing', async () => {
    put(path.join(sb.outside, 'exists', 'f.txt'), 'hello');
    symlinkSync(path.join(sb.outside, 'exists'), path.join(sb.inbox, 'l1'));
    expect(await probeInboxFile('l1/f.txt', 5, { root: sb.inbox })).toBe('missing');
  });

  it('이름이 너무 긴 경로는 변환 실패가 아니라 path_not_allowed', async () => {
    expect(await codeOf(`${'a'.repeat(300)}.png`)).toBe('attachment_path_not_allowed');
  });
});

describe('보이지 않는 글자가 든 이름', () => {
  for (const [label, ch] of [['태그 문자', '\u{E0041}'], ['LRM', '\u200E'], ['RLM', '\u200F'], ['ALM', '\u061C'], ['제로폭 공백', '\u200B'], ['BOM', '\uFEFF']]) {
    it(`${label} 가 든 이름은 path_not_allowed`, async () => {
      expect(await codeOf(`a${ch}b.png`)).toBe('attachment_path_not_allowed');
    });
  }

  it('이모지 이름에 쓰는 ZWJ 는 받는다', async () => {
    put(path.join(sb.inbox, 'a\u200Db.txt'));
    expect(await codeOf('a\u200Db.txt')).toBe('opened');
  });
});

describe('DB 폴더 옆 폴더', () => {
  for (const name of ['backups', 'logs', 'quarantine', 'tmp']) {
    it(`받는 폴더가 DB 폴더의 ${name} 이거나 그 안이면 기동 실패`, async () => {
      const dbPath = path.join(sb.base, 'data', 'memory.db');
      for (const inboxDir of [path.join(sb.base, 'data', name), path.join(sb.base, 'data', name, 'inner')]) {
        mkdirSync(inboxDir, { recursive: true });
        await expect(assertAttachmentInboxSafe({ enabled: true, inboxDir, dbPath })).rejects.toBeInstanceOf(AttachmentInboxUnsafeError);
      }
    });
  }

  it('어긋난 받는 폴더의 경고는 여러 번 불러도 한 번만 낸다', async () => {
    put(path.join(sb.base, 'data', 'memory.db'));
    const inbox = path.join(sb.base, 'warn-inbox');
    symlinkSync(path.join(sb.base, 'data'), inbox);
    const write = vi.mocked(process.stderr.write);
    write.mockClear();
    for (let i = 0; i < 3; i++) expect(await codeOf('memory.db', inbox)).toBe('attachment_inbox_missing');
    expect(write.mock.calls.filter(([line]) => String(line).includes('[CONFIG WARN]'))).toHaveLength(1);
  });

  it('받는 폴더 판정은 5초 동안 같은 값을 쓰고 그 뒤 다시 본다', async () => {
    put(path.join(sb.base, 'data', 'memory.db'));
    const inbox = path.join(sb.base, 'cache-inbox');
    symlinkSync(path.join(sb.base, 'data'), inbox);
    put(path.join(sb.base, 'data', 'f.txt'));
    const start = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(start);
    expect(await codeOf('f.txt', inbox)).toBe('attachment_inbox_missing');
    process.env.DB_PATH = path.join(sb.base, 'elsewhere', 'memory.db');
    now.mockReturnValue(start + 4000);
    expect(await codeOf('f.txt', inbox)).toBe('attachment_inbox_missing');
    now.mockReturnValue(start + 6000);
    expect(await codeOf('f.txt', inbox)).toBe('opened');
  });

  it('기동 뒤 DB 폴더를 가리키게 만든 받는 폴더는 첫 첨부 때 막는다', async () => {
    put(path.join(sb.base, 'data', 'memory.db'));
    const inbox = path.join(sb.base, 'late-inbox');
    expect(await codeOf('memory.db', inbox)).toBe('attachment_inbox_missing');
    symlinkSync(path.join(sb.base, 'data'), inbox);
    expect(await codeOf('memory.db', inbox)).toBe('attachment_inbox_missing');
  });
});
