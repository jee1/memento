import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveAttachmentConfig } from './attachment-config.js';

const KEYS = [
  'MEMENTO_ATTACHMENTS_ENABLED',
  'MEMENTO_ATTACHMENT_INBOX_DIR',
  'MEMENTO_ATTACHMENT_INBOX_HOST_DIR',
  'MEMENTO_ATTACHMENT_MAX_BYTES',
  'MEMENTO_ATTACHMENT_MAX_PER_CALL',
  'MEMENTO_ATTACHMENT_TEXT_MAX_CHARS',
  'MEMENTO_ATTACHMENT_MODULES_DIR',
] as const;
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  vi.restoreAllMocks();
});

function clear() {
  for (const key of KEYS) delete process.env[key];
}

describe('resolveAttachmentConfig (#1937)', () => {
  it('설정이 없으면 꺼짐과 spec 14 의 기본값이다', () => {
    clear();
    expect(resolveAttachmentConfig()).toEqual({
      attachmentsEnabled: false,
      attachmentInboxDir: path.join(os.homedir(), '.memento', 'inbox'),
      attachmentInboxHostDir: undefined,
      attachmentMaxBytes: 10485760,
      attachmentMaxPerCall: 5,
      attachmentTextMaxChars: 15000,
      attachmentModulesDir: path.join(os.homedir(), '.memento', 'attachment-modules'),
    });
  });

  it('값을 읽고 앞의 ~/ 를 홈으로 펼친다. 빈 값은 미설정이다', () => {
    clear();
    process.env.MEMENTO_ATTACHMENTS_ENABLED = 'true';
    process.env.MEMENTO_ATTACHMENT_INBOX_DIR = '~/in/box';
    process.env.MEMENTO_ATTACHMENT_INBOX_HOST_DIR = '/host/inbox';
    process.env.MEMENTO_ATTACHMENT_MAX_BYTES = '2048';
    process.env.MEMENTO_ATTACHMENT_MAX_PER_CALL = '2';
    process.env.MEMENTO_ATTACHMENT_TEXT_MAX_CHARS = '';
    process.env.MEMENTO_ATTACHMENT_MODULES_DIR = '~/mods';
    expect(resolveAttachmentConfig()).toMatchObject({
      attachmentsEnabled: true,
      attachmentInboxDir: path.join(os.homedir(), 'in', 'box'),
      attachmentInboxHostDir: '/host/inbox',
      attachmentMaxBytes: 2048,
      attachmentMaxPerCall: 2,
      attachmentTextMaxChars: 15000,
      attachmentModulesDir: path.join(os.homedir(), 'mods'),
    });
  });

  it('양의 정수가 아닌 값은 기본값으로 떨어지고 [CONFIG WARN] 한 줄을 남긴다', () => {
    clear();
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    process.env.MEMENTO_ATTACHMENT_MAX_BYTES = '-5';
    process.env.MEMENTO_ATTACHMENT_MAX_PER_CALL = 'abc';
    process.env.MEMENTO_ATTACHMENT_TEXT_MAX_CHARS = '0';
    const config = resolveAttachmentConfig();
    expect([config.attachmentMaxBytes, config.attachmentMaxPerCall, config.attachmentTextMaxChars]).toEqual([10485760, 5, 15000]);
    const lines = write.mock.calls.map(([line]) => String(line));
    expect(lines).toHaveLength(3);
    expect(lines.every((line) => line.startsWith('[CONFIG WARN] MEMENTO_ATTACHMENT_'))).toBe(true);
  });

  it('한 호출 첨부 수는 1~5 로 자르고 경고한다', () => {
    clear();
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    process.env.MEMENTO_ATTACHMENT_MAX_PER_CALL = '9';
    expect(resolveAttachmentConfig().attachmentMaxPerCall).toBe(5);
    expect(String(write.mock.calls[0][0])).toMatch(/^\[CONFIG WARN\] MEMENTO_ATTACHMENT_MAX_PER_CALL=9 /);
  });

  it('글 합계는 2,000 x 첨부 수 + 5,000 아래로 내려가지 않고 경고한다', () => {
    clear();
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    process.env.MEMENTO_ATTACHMENT_MAX_PER_CALL = '2';
    process.env.MEMENTO_ATTACHMENT_TEXT_MAX_CHARS = '8000';
    expect(resolveAttachmentConfig().attachmentTextMaxChars).toBe(9000);
    expect(write.mock.calls).toHaveLength(1);
    process.env.MEMENTO_ATTACHMENT_TEXT_MAX_CHARS = '9000';
    write.mockClear();
    expect(resolveAttachmentConfig().attachmentTextMaxChars).toBe(9000);
    expect(write.mock.calls).toHaveLength(0);
    delete process.env.MEMENTO_ATTACHMENT_MAX_PER_CALL;
    process.env.MEMENTO_ATTACHMENT_TEXT_MAX_CHARS = '1000';
    expect(resolveAttachmentConfig().attachmentTextMaxChars).toBe(15000);
  });
  it('첨부 수 0 은 1 로, 파일 크기는 100MB 천장으로 자르고 경고한다', () => {
    clear();
    const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    process.env.MEMENTO_ATTACHMENT_MAX_PER_CALL = '0';
    process.env.MEMENTO_ATTACHMENT_MAX_BYTES = String(16 * 1024 ** 3);
    const config = resolveAttachmentConfig();
    expect(config.attachmentMaxPerCall).toBe(1);
    expect(config.attachmentMaxBytes).toBe(100 * 1024 * 1024);
    expect(warn.mock.calls.map(([line]) => String(line)).join('')).toMatch(/MAX_PER_CALL[\s\S]*MAX_BYTES|MAX_BYTES[\s\S]*MAX_PER_CALL/);
  });
});
