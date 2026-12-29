import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, linkSync, mkdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AttachmentError, type AttachmentErrorCode } from '../attachment-errors.js';
import { hashOpenedAttachment, openInboxAttachment, probeInboxFile, readAttachmentBytes } from '../attachment-path-guard.js';
import { createSandbox, put, type Sandbox } from './test-attachment-fs.js';

let sb: Sandbox;
beforeEach(() => {
  sb = createSandbox();
});
afterEach(() => {
  vi.restoreAllMocks();
  sb.cleanup();
});

async function codeOf(promise: Promise<unknown>): Promise<AttachmentError> {
  try {
    const value = (await promise) as { handle?: { close(): Promise<void> } };
    await value?.handle?.close();
  } catch (error) {
    expect(error).toBeInstanceOf(AttachmentError);
    return error as AttachmentError;
  }
  throw new Error('expected AttachmentError');
}

async function expectCode(rawPath: string, code: AttachmentErrorCode, opts: Parameters<typeof openInboxAttachment>[1] = {}) {
  const error = await codeOf(openInboxAttachment(rawPath, { root: sb.inbox, ...opts }));
  expect(error.code).toBe(code);
  return error;
}

describe('openInboxAttachment: 정상 경로', () => {
  it('상대 경로를 열고 정규화한 relPath, 크기, 읽기 결과를 돌려준다', async () => {
    put(path.join(sb.inbox, 'a', 'pic.png'), 'abc');
    const opened = await openInboxAttachment('a/./b/../pic.png', { root: sb.inbox });
    expect(opened.relPath).toBe('a/pic.png');
    expect(opened.size).toBe(3);
    const { bytes, sha256 } = await readAttachmentBytes(opened.handle, 10);
    expect(bytes.toString()).toBe('abc');
    expect(sha256).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('설정 뿌리 아래 절대 경로를 받는다', async () => {
    const file = put(path.join(sb.inbox, 'x.txt'));
    const opened = await openInboxAttachment(file, { root: sb.inbox });
    expect(opened.relPath).toBe('x.txt');
    await opened.handle.close();
  });

  it('뿌리가 링크면 설정 경로와 realpath 로 보낸 절대 경로를 모두 받는다', async () => {
    put(path.join(sb.inbox, 'x.txt'));
    const rootLink = path.join(sb.base, 'inbox-link');
    symlinkSync(sb.inbox, rootLink);
    for (const raw of [path.join(rootLink, 'x.txt'), path.join(sb.inbox, 'x.txt'), 'x.txt']) {
      const opened = await openInboxAttachment(raw, { root: rootLink });
      expect(opened.relPath).toBe('x.txt');
      await opened.handle.close();
    }
  });
});

describe('openInboxAttachment: 경로 탈출', () => {
  it('.. 로 밖을 가리키면 거절한다', async () => {
    put(path.join(sb.outside, 'secret.txt'));
    await expectCode('../outside/secret.txt', 'attachment_path_not_allowed');
    await expectCode('a/../../outside/secret.txt', 'attachment_path_not_allowed');
  });

  it('밖 절대 경로는 파일이 있든 없든 같은 코드와 상대 경로 안내를 준다', async () => {
    const present = put(path.join(sb.outside, 'secret.txt'));
    const absent = path.join(sb.outside, 'none.txt');
    const a = await expectCode(present, 'attachment_path_not_allowed');
    const b = await expectCode(absent, 'attachment_path_not_allowed');
    expect(a.message).toBe(b.message);
    expect(a.message).toContain('받는 폴더 기준 상대 경로로 보내십시오');
  });

  it('받는 폴더 자신, 빈 값, NUL, 4,097자 경로를 거절한다', async () => {
    await expectCode('.', 'attachment_path_not_allowed');
    await expectCode(sb.inbox, 'attachment_path_not_allowed');
    await expectCode('', 'attachment_path_not_allowed');
    await expectCode('a\0b.png', 'attachment_path_not_allowed');
    await expectCode('a'.repeat(4097), 'attachment_path_not_allowed');
  });

  it('뿌리 이름을 접두로 공유하는 형제 폴더는 밖이다', async () => {
    const sibling = path.join(sb.base, 'inbox-evil');
    put(path.join(sibling, 'x.txt'));
    await expectCode(path.join(sibling, 'x.txt'), 'attachment_path_not_allowed');
  });

  it('중간 디렉터리 링크로 밖을 가리키면 거절한다', async () => {
    put(path.join(sb.outside, 'secret.txt'));
    symlinkSync(sb.outside, path.join(sb.inbox, 'jump'));
    await expectCode('jump/secret.txt', 'attachment_path_not_allowed');
  });

  it('마지막 이름이 링크면 안쪽을 가리켜도 거절한다', async () => {
    put(path.join(sb.inbox, 'real.txt'));
    put(path.join(sb.outside, 'secret.txt'));
    symlinkSync(path.join(sb.outside, 'secret.txt'), path.join(sb.inbox, 'out-link.txt'));
    symlinkSync(path.join(sb.inbox, 'real.txt'), path.join(sb.inbox, 'in-link.txt'));
    await expectCode('out-link.txt', 'attachment_path_not_allowed');
    await expectCode('in-link.txt', 'attachment_path_not_allowed');
  });

  it('하드 링크(nlink 2)를 거절한다', async () => {
    const secret = put(path.join(sb.outside, 'secret.txt'));
    linkSync(secret, path.join(sb.inbox, 'hard.txt'));
    await expectCode('hard.txt', 'attachment_path_not_allowed');
  });

  it('받는 폴더 밖 링크 너머의 있고 없음이 오류 코드로 드러나지 않는다', async () => {
    put(path.join(sb.outside, 'secret.txt'));
    mkdirSync(path.join(sb.outside, 'realdir'));
    symlinkSync(sb.outside, path.join(sb.inbox, 'jump'));
    for (const raw of ['jump/none.txt', 'jump/none/x.png', 'jump/secret.txt/x.png', 'jump/realdir/x.png', 'jump/secret.txt/a/b.png']) {
      await expectCode(raw, 'attachment_path_not_allowed');
    }
  });

  it('제어 문자, 줄 구분 문자, 방향 제어 문자가 든 경로를 거절한다', async () => {
    for (const bad of ['a\nb.png', 'a\tb.png', 'a\u007fb.png', 'a\u0085b.png', 'a\u2028b.png', 'a\u202eb.png', 'a\u2066b.png']) {
      await expectCode(bad, 'attachment_path_not_allowed');
    }
    put(path.join(sb.inbox, '한글 이름 (1).png'));
    const opened = await openInboxAttachment('한글 이름 (1).png', { root: sb.inbox });
    await opened.handle.close();
  });

  it('폴더를 거절한다', async () => {
    mkdirSync(path.join(sb.inbox, 'dir'));
    await expectCode('dir', 'attachment_path_not_allowed');
  });

  it('FIFO 는 멈추지 않고 곧 거절한다', async () => {
    execFileSync('mkfifo', [path.join(sb.inbox, 'pipe')]);
    const started = Date.now();
    await expectCode('pipe', 'attachment_path_not_allowed');
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('소켓을 거절한다', async () => {
    const socketPath = path.join(sb.inbox, 's.sock');
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      await expectCode('s.sock', 'attachment_path_not_allowed');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('검사와 열기 사이에 부모를 링크로 바꿔치면 밖 파일을 열지 않는다', async () => {
    put(path.join(sb.inbox, 'sub', 'a.txt'), 'inside');
    put(path.join(sb.outside, 'a.txt'), 'SECRET');
    await expectCode('sub/a.txt', 'attachment_path_not_allowed', {
      afterParentCheck: () => {
        renameSync(path.join(sb.inbox, 'sub'), path.join(sb.inbox, 'sub-old'));
        symlinkSync(sb.outside, path.join(sb.inbox, 'sub'));
      },
    });
  });

  it('검사와 열기 사이에 파일을 링크로 바꿔치면 거절한다', async () => {
    put(path.join(sb.inbox, 'a.txt'), 'inside');
    put(path.join(sb.outside, 'a.txt'), 'SECRET');
    await expectCode('a.txt', 'attachment_path_not_allowed', {
      afterParentCheck: () => {
        unlinkSync(path.join(sb.inbox, 'a.txt'));
        symlinkSync(path.join(sb.outside, 'a.txt'), path.join(sb.inbox, 'a.txt'));
      },
    });
  });
});

describe('openInboxAttachment: 오류 구분', () => {
  it('받는 폴더 안에서 부모가 없거나 파일이 없으면 not_found', async () => {
    await expectCode('nope/a.png', 'attachment_not_found');
    await expectCode('nope.png', 'attachment_not_found');
    put(path.join(sb.inbox, 'file.txt'));
    await expectCode('file.txt/child.png', 'attachment_not_found');
  });

  it('받는 폴더가 없거나 파일이면 inbox_missing 이고 나중에 만들면 쓰인다', async () => {
    const root = path.join(sb.base, 'later');
    await expect(openInboxAttachment('a.txt', { root })).rejects.toMatchObject({ code: 'attachment_inbox_missing' });
    writeFileSync(path.join(sb.base, 'afile'), 'x');
    await expect(openInboxAttachment('a.txt', { root: path.join(sb.base, 'afile') })).rejects.toMatchObject({
      code: 'attachment_inbox_missing',
    });
    put(path.join(root, 'a.txt'));
    const opened = await openInboxAttachment('a.txt', { root });
    await opened.handle.close();
  });

  it.skipIf(process.getuid?.() === 0)('권한 오류는 unreadable 이고 docker 안내를 붙인다', async () => {
    put(path.join(sb.inbox, 'locked.txt'));
    put(path.join(sb.inbox, 'dir', 'f.txt'));
    chmodSync(path.join(sb.inbox, 'locked.txt'), 0o000);
    chmodSync(path.join(sb.inbox, 'dir'), 0o000);
    try {
      const file = await expectCode('locked.txt', 'attachment_unreadable');
      expect(file.message).toContain('uid 1001');
      await expectCode('dir/f.txt', 'attachment_unreadable');
    } finally {
      chmodSync(path.join(sb.inbox, 'dir'), 0o700);
    }
  });

  it('크기 상한을 넘으면 열 때 too_large(bytes)', async () => {
    put(path.join(sb.inbox, 'big.bin'), Buffer.alloc(101));
    const error = await expectCode('big.bin', 'attachment_too_large', { maxBytes: 100 });
    expect(error.limit).toBe('bytes');
    put(path.join(sb.inbox, 'edge.bin'), Buffer.alloc(100));
    const opened = await openInboxAttachment('edge.bin', { root: sb.inbox, maxBytes: 100 });
    await opened.handle.close();
  });

  it('Windows 는 파일 시스템을 보기 전에 platform_unsupported', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const error = await codeOf(openInboxAttachment('a.txt', { root: path.join(sb.base, 'does-not-exist') }));
    expect(error.code).toBe('attachment_platform_unsupported');
    expect(await probeInboxFile('a.txt', 1, { root: sb.inbox })).toBe('missing');
  });

  it('어떤 오류 메시지에도 서버 절대 경로가 없다', async () => {
    put(path.join(sb.outside, 'secret.txt'));
    put(path.join(sb.inbox, 'big.bin'), Buffer.alloc(10));
    linkSync(path.join(sb.outside, 'secret.txt'), path.join(sb.inbox, 'hard.txt'));
    const errors = [
      await expectCode(path.join(sb.outside, 'secret.txt'), 'attachment_path_not_allowed'),
      await expectCode('hard.txt', 'attachment_path_not_allowed'),
      await expectCode('missing/a.png', 'attachment_not_found'),
      await expectCode('big.bin', 'attachment_too_large', { maxBytes: 5 }),
      await codeOf(openInboxAttachment('a.txt', { root: path.join(sb.base, 'no-inbox') })),
    ];
    for (const error of errors) {
      expect(error.message).not.toContain(sb.base);
      expect(error.message).not.toMatch(/\/(tmp|home|app)\//);
    }
  });
});

describe('readAttachmentBytes', () => {
  it('상한을 넘기면 끝까지 읽지 않고 멈추고 핸들을 닫는다', async () => {
    put(path.join(sb.inbox, 'grow.bin'), Buffer.alloc(300 * 1024, 1));
    const opened = await openInboxAttachment('grow.bin', { root: sb.inbox, maxBytes: 1024 * 1024 });
    const spy = vi.spyOn(opened.handle, 'read');
    await expect(readAttachmentBytes(opened.handle, 100 * 1024)).rejects.toMatchObject({
      code: 'attachment_too_large',
      limit: 'bytes',
    });
    expect(spy.mock.calls.length).toBeLessThanOrEqual(3);
    expect(opened.handle.fd).toBe(-1);
  });

  it('상한과 같은 크기는 읽는다', async () => {
    put(path.join(sb.inbox, 'edge.bin'), Buffer.alloc(70_000, 7));
    const opened = await openInboxAttachment('edge.bin', { root: sb.inbox });
    const { bytes } = await readAttachmentBytes(opened.handle, 70_000);
    expect(bytes.length).toBe(70_000);
  });
});

describe('hashOpenedAttachment', () => {
  it('200KB 파일의 값이 createHash 로 센 값과 같고, 이어서 같은 핸들로 처음부터 다 읽힌다', async () => {
    const content = Buffer.alloc(200 * 1024, 3);
    put(path.join(sb.inbox, 'big.bin'), content);
    const opened = await openInboxAttachment('big.bin', { root: sb.inbox });
    const expected = createHash('sha256').update(content).digest('hex');
    expect(await hashOpenedAttachment(opened)).toBe(expected);
    const { bytes, sha256 } = await readAttachmentBytes(opened.handle);
    expect(bytes.length).toBe(200 * 1024);
    expect(sha256).toBe(expected);
  });

  it('연 뒤 파일이 자라도 열 때 크기까지만 센다', async () => {
    const content = Buffer.alloc(1024, 5);
    const file = put(path.join(sb.inbox, 'grow.bin'), content);
    const opened = await openInboxAttachment('grow.bin', { root: sb.inbox });
    appendFileSync(file, Buffer.alloc(1024, 9));
    const expected = createHash('sha256').update(content).digest('hex');
    expect(await hashOpenedAttachment(opened)).toBe(expected);
    await opened.handle.close();
  });

  it('이미 끊긴 AbortSignal 을 주면 attachment_conversion_timeout 으로 끝난다', async () => {
    put(path.join(sb.inbox, 'abort.bin'), Buffer.alloc(1024, 1));
    const opened = await openInboxAttachment('abort.bin', { root: sb.inbox });
    const controller = new AbortController();
    controller.abort();
    const error = await codeOf(hashOpenedAttachment(opened, controller.signal));
    expect(error.code).toBe('attachment_conversion_timeout');
    await opened.handle.close();
  });
});

describe('probeInboxFile', () => {
  it('present, changed, missing 을 가른다', async () => {
    put(path.join(sb.inbox, 'a', 'x.png'), 'abcd');
    expect(await probeInboxFile('a/x.png', 4, { root: sb.inbox })).toBe('present');
    expect(await probeInboxFile('a/x.png', 5, { root: sb.inbox })).toBe('changed');
    expect(await probeInboxFile('a/none.png', 4, { root: sb.inbox })).toBe('missing');
    expect(await probeInboxFile('none/x.png', 4, { root: sb.inbox })).toBe('missing');
    expect(await probeInboxFile('a/x.png', 4, { root: path.join(sb.base, 'no-inbox') })).toBe('missing');
  });

  it('받는 폴더 밖, 링크, 하드 링크, 폴더는 크기가 맞아도 missing', async () => {
    const secret = put(path.join(sb.outside, 'secret.txt'), 'abcd');
    symlinkSync(secret, path.join(sb.inbox, 'link.txt'));
    symlinkSync(sb.outside, path.join(sb.inbox, 'jump'));
    linkSync(secret, path.join(sb.inbox, 'hard.txt'));
    mkdirSync(path.join(sb.inbox, 'dir'));
    for (const rel of ['../outside/secret.txt', secret, 'link.txt', 'jump/secret.txt', 'hard.txt', 'dir', '', 'a\0b', 'a\nb']) {
      expect(await probeInboxFile(rel, 4, { root: sb.inbox }), rel).toBe('missing');
    }
  });
});
