import { mkdirSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openInboxAttachment, probeInboxFile } from '../attachment-path-guard.js';
import { createSandbox, put, type Sandbox } from './test-attachment-fs.js';

// 실제 lstat 을 그대로 부르는 감시자일 뿐이다. 받는 폴더 밖 경로로 lstat 이 불렸는지만 기록한다.
const lstatCalls = vi.hoisted(() => [] as string[]);
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    lstat: ((...args: Parameters<typeof actual.lstat>) => {
      lstatCalls.push(String(args[0]));
      return actual.lstat(...args);
    }) as typeof actual.lstat,
  };
});

let sb: Sandbox;
beforeEach(() => {
  sb = createSandbox();
  lstatCalls.length = 0;
});
afterEach(() => sb.cleanup());

describe('받는 폴더 밖 파일은 lstat 하지 않는다 (spec 9.2, 16)', () => {
  it('probe: 링크 너머와 .. 와 절대 경로는 missing 이고 밖 경로로 lstat 이 불리지 않는다', async () => {
    put(path.join(sb.outside, 'secret.txt'), 'abcd');
    mkdirSync(path.join(sb.outside, 'sub'));
    symlinkSync(sb.outside, path.join(sb.inbox, 'jump'));
    for (const rel of ['jump/secret.txt', 'jump/sub/x', '../outside/secret.txt', path.join(sb.outside, 'secret.txt')]) {
      expect(await probeInboxFile(rel, 4, { root: sb.inbox }), rel).toBe('missing');
    }
    expect(lstatCalls.filter((p) => p.startsWith(sb.outside))).toEqual([]);
  });

  it('open: 밖 경로로 lstat 이 불리지 않는다', async () => {
    put(path.join(sb.outside, 'secret.txt'), 'abcd');
    symlinkSync(sb.outside, path.join(sb.inbox, 'jump'));
    for (const rel of ['jump/secret.txt', 'jump/none.txt', '../outside/secret.txt', path.join(sb.outside, 'secret.txt')]) {
      await expect(openInboxAttachment(rel, { root: sb.inbox }), rel).rejects.toMatchObject({ code: 'attachment_path_not_allowed' });
    }
    expect(lstatCalls.filter((p) => p.startsWith(sb.outside))).toEqual([]);
  });

  it('받는 폴더 안 정상 파일은 lstat 으로 확인한다(감시자가 실제로 동작한다)', async () => {
    put(path.join(sb.inbox, 'a.png'), 'abcd');
    expect(await probeInboxFile('a.png', 4, { root: sb.inbox })).toBe('present');
    expect(lstatCalls.some((p) => p.startsWith(sb.inbox))).toBe(true);
  });
});
