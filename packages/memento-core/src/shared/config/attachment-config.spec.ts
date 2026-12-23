import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveAttachmentConfig } from './attachment-config.js';
import { PAGE_OCR_MAX_PAGES } from '../../domains/memory/attachment/attachment-page-ocr.js';

const KEYS = [
  'MEMENTO_ATTACHMENTS_ENABLED',
  'MEMENTO_ATTACHMENT_INBOX_DIR',
  'MEMENTO_ATTACHMENT_INBOX_HOST_DIR',
  'MEMENTO_ATTACHMENT_MAX_BYTES',
  'MEMENTO_ATTACHMENT_MAX_PER_CALL',
  'MEMENTO_ATTACHMENT_TEXT_MAX_CHARS',
  'MEMENTO_ATTACHMENT_MODULES_DIR',
  'MEMENTO_ATTACHMENT_PDF_OCR_MAX_PAGES',
  'MEMENTO_STT_COMMAND',
  'MEMENTO_IMAGE_DESCRIBE_COMMAND',
  'MEMENTO_STT_MAX_BYTES',
  'MEMENTO_STT_MAX_SECONDS',
  'MEMENTO_STT_TIME_FACTOR',
  'MEMENTO_ATTACHMENT_STORE_MAX_BYTES',
  'MEMENTO_ATTACHMENT_STORE_DIR',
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
      attachmentPdfOcrMaxPages: 0,
      attachmentTextEgress: false,
      sttCommand: undefined,
      sttMaxBytes: 209715200,
      sttMaxSeconds: 1800,
      sttTimeFactor: 3,
      attachmentStoreMaxBytes: 0,
      attachmentStoreDir: undefined,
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
  it('첨부 수 0 은 1 로, 파일 크기는 50MB 천장으로 자르고 경고한다', () => {
    clear();
    const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    process.env.MEMENTO_ATTACHMENT_MAX_PER_CALL = '0';
    process.env.MEMENTO_ATTACHMENT_MAX_BYTES = String(16 * 1024 ** 3);
    const config = resolveAttachmentConfig();
    expect(config.attachmentMaxPerCall).toBe(1);
    expect(config.attachmentMaxBytes).toBe(50 * 1024 * 1024);
    expect(warn.mock.calls.map(([line]) => String(line)).join('')).toMatch(/MAX_PER_CALL[\s\S]*MAX_BYTES|MAX_BYTES[\s\S]*MAX_PER_CALL/);
  });

  it('받아쓰기 명령은 JSON 문자열 배열이나 절대 경로 하나를 받고 공백으로 나누지 않는다', () => {
    clear();
    process.env.MEMENTO_STT_COMMAND = '["/opt/stt/bin/python", "/opt/stt/stt.py"]';
    expect(resolveAttachmentConfig().sttCommand).toEqual(['/opt/stt/bin/python', '/opt/stt/stt.py']);
    process.env.MEMENTO_STT_COMMAND = '/opt/my stt/run';
    expect(resolveAttachmentConfig().sttCommand).toEqual(['/opt/my stt/run']);
  });

  it('compose 가 넘기는 빈 값과 공백뿐인 값은 미설정이고 경고가 없다', () => {
    clear();
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    for (const raw of ['', '   ']) {
      process.env.MEMENTO_STT_COMMAND = raw;
      process.env.MEMENTO_STT_MAX_BYTES = raw;
      process.env.MEMENTO_STT_MAX_SECONDS = raw;
      expect(resolveAttachmentConfig()).toMatchObject({ sttCommand: undefined, sttMaxBytes: 209715200, sttMaxSeconds: 1800 });
    }
    expect(write.mock.calls).toHaveLength(0);
  });

  it('틀린 받아쓰기 명령은 없음과 값 없는 [CONFIG WARN] 한 줄이다', () => {
    clear();
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    for (const raw of ['stt.py', '["python", "/opt/stt.py"]', '[]', '[1]', '["/opt/a", ""]', '[not json', '{"a":1}']) {
      process.env.MEMENTO_STT_COMMAND = raw;
      expect(resolveAttachmentConfig().sttCommand).toBeUndefined();
    }
    const lines = write.mock.calls.map(([line]) => String(line));
    expect(lines).toHaveLength(7);
    expect(lines.every((line) => line.startsWith('[CONFIG WARN] MEMENTO_STT_COMMAND 는 ') && !line.includes('stt.py'))).toBe(true);
  });

  it('그림 설명 명령은 받아쓰기 명령과 같은 모양 검사를 지나고, 틀리면 값 없는 경고 한 줄이다', () => {
    clear();
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    expect(resolveAttachmentConfig().imageDescribeCommand).toBeUndefined();
    process.env.MEMENTO_IMAGE_DESCRIBE_COMMAND = '["/usr/local/bin/node", "/app/d.mjs", "http://10.0.0.5:8000/v1/chat/completions"]';
    expect(resolveAttachmentConfig()).toMatchObject({
      imageDescribeCommand: ['/usr/local/bin/node', '/app/d.mjs', 'http://10.0.0.5:8000/v1/chat/completions'],
      sttCommand: undefined,
    });
    expect(write.mock.calls).toHaveLength(0);
    process.env.MEMENTO_IMAGE_DESCRIBE_COMMAND = '["node", "/app/d.mjs"]';
    expect(resolveAttachmentConfig().imageDescribeCommand).toBeUndefined();
    expect(write.mock.calls.map(([line]) => String(line))).toEqual([expect.stringMatching(/^\[CONFIG WARN\] MEMENTO_IMAGE_DESCRIBE_COMMAND 는 (?!.*d\.mjs).*그림 설명을 쓰지 않습니다\.\n$/)]);
  });

  it('소리 크기는 1~1,024MB, 길이는 60~14,400초로 자르고 경고한다', () => {
    clear();
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    process.env.MEMENTO_STT_MAX_BYTES = '1';
    process.env.MEMENTO_STT_MAX_SECONDS = '99999';
    expect(resolveAttachmentConfig()).toMatchObject({ sttMaxBytes: 1024 * 1024, sttMaxSeconds: 14_400 });
    process.env.MEMENTO_STT_MAX_BYTES = String(4 * 1024 ** 3);
    process.env.MEMENTO_STT_MAX_SECONDS = '10';
    expect(resolveAttachmentConfig()).toMatchObject({ sttMaxBytes: 1024 * 1024 * 1024, sttMaxSeconds: 60 });
    expect(write.mock.calls).toHaveLength(4);
  });

  it('받아쓰기 시간 배수는 1~20 으로 자르고 경고한다', () => {
    clear();
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    process.env.MEMENTO_STT_TIME_FACTOR = '7';
    expect(resolveAttachmentConfig().sttTimeFactor).toBe(7);
    process.env.MEMENTO_STT_TIME_FACTOR = '50';
    expect(resolveAttachmentConfig().sttTimeFactor).toBe(20);
    expect(write.mock.calls).toHaveLength(1);
  });

  it('PDF 쪽 글자 읽기의 쪽 상한은 빈 값이면 꺼짐, 0~12 밖이면 자르고 경고한다', () => {
    clear();
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    for (const [raw, pages] of [['', 0], ['0', 0], ['8', 8], ['12', 12]] as const) {
      process.env.MEMENTO_ATTACHMENT_PDF_OCR_MAX_PAGES = raw;
      expect(resolveAttachmentConfig().attachmentPdfOcrMaxPages).toBe(pages);
    }
    expect(write.mock.calls).toHaveLength(0);
    process.env.MEMENTO_ATTACHMENT_PDF_OCR_MAX_PAGES = '50';
    expect(resolveAttachmentConfig().attachmentPdfOcrMaxPages).toBe(PAGE_OCR_MAX_PAGES);
    process.env.MEMENTO_ATTACHMENT_PDF_OCR_MAX_PAGES = '-1';
    expect(resolveAttachmentConfig().attachmentPdfOcrMaxPages).toBe(0);
    expect(write.mock.calls).toHaveLength(2);
  });

  it('복사본 보관 기본은 0 과 undefined 이고 경고가 없다', () => {
    clear();
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    expect(resolveAttachmentConfig()).toMatchObject({ attachmentStoreMaxBytes: 0, attachmentStoreDir: undefined });
    expect(write.mock.calls).toHaveLength(0);
  });

  it('복사본 보관 크기 0 은 경고 없이 그대로다', () => {
    clear();
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    process.env.MEMENTO_ATTACHMENT_STORE_MAX_BYTES = '0';
    expect(resolveAttachmentConfig().attachmentStoreMaxBytes).toBe(0);
    expect(write.mock.calls).toHaveLength(0);
  });

  it('복사본 보관 크기는 1MiB~1GiB 로 자르고 경고한다', () => {
    clear();
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    process.env.MEMENTO_ATTACHMENT_STORE_MAX_BYTES = '1';
    expect(resolveAttachmentConfig().attachmentStoreMaxBytes).toBe(1048576);
    process.env.MEMENTO_ATTACHMENT_STORE_MAX_BYTES = '2147483648';
    expect(resolveAttachmentConfig().attachmentStoreMaxBytes).toBe(1073741824);
    process.env.MEMENTO_ATTACHMENT_STORE_MAX_BYTES = '209715200';
    expect(resolveAttachmentConfig().attachmentStoreMaxBytes).toBe(209715200);
    expect(write.mock.calls).toHaveLength(2);
    expect(write.mock.calls.map(([line]) => String(line)).join('')).toMatch(/^\[CONFIG WARN\] MEMENTO_ATTACHMENT_STORE_MAX_BYTES=1 /);
  });

  it('복사본 보관 크기가 정수가 아니면 0 과 경고다', () => {
    clear();
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    process.env.MEMENTO_ATTACHMENT_STORE_MAX_BYTES = 'abc';
    expect(resolveAttachmentConfig().attachmentStoreMaxBytes).toBe(0);
    expect(write.mock.calls.map(([line]) => String(line))).toEqual([expect.stringMatching(/^\[CONFIG WARN\] MEMENTO_ATTACHMENT_STORE_MAX_BYTES="abc" /)]);
  });

  it('복사본 보관 폴더는 ~/x 를 홈 아래 절대 경로로 만들고 빈 글자는 undefined 다', () => {
    clear();
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    process.env.MEMENTO_ATTACHMENT_STORE_DIR = '~/x';
    expect(resolveAttachmentConfig().attachmentStoreDir).toBe(path.join(os.homedir(), 'x'));
    process.env.MEMENTO_ATTACHMENT_STORE_DIR = '';
    expect(resolveAttachmentConfig().attachmentStoreDir).toBeUndefined();
    expect(write.mock.calls).toHaveLength(0);
  });
});
