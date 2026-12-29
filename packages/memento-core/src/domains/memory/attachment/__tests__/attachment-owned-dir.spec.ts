import { chmodSync, mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureOwnedDir } from '../attachment-owned-dir.js';
import { createJobDir } from '../attachment-temp.js';
import { modeOf } from './store-test-kit.js';
import { createSandbox, type Sandbox } from './test-attachment-fs.js';

const pathChmod = vi.hoisted(() => ({ calls: [] as unknown[] }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, chmodSync: (...args: Parameters<typeof fs.chmodSync>) => { pathChmod.calls.push(args[0]); fs.chmodSync(...args); } };
});

/** 폴더 권한 설정 정리 (#1937) */
let sb: Sandbox;
let umask: number;
beforeEach(() => {
  sb = createSandbox();
  umask = process.umask();
});
afterEach(() => {
  process.umask(umask);
  sb.cleanup();
});

describe.skipIf(process.platform === 'win32')('서버 사용자의 폴더 만들기', () => {
  it.each([0o000, 0o022, 0o300, 0o400, 0o777])('umask 가 %o 여도 새 폴더는 0700 이고 umask 는 그대로다', (mask) => {
    const dir = path.join(sb.base, 'owned');
    process.umask(mask);
    ensureOwnedDir(dir);
    expect(process.umask()).toBe(mask);
    process.umask(umask);
    expect(modeOf(dir)).toBe(0o700);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('umask 가 소유자 읽기를 빼도 변환 임시 뿌리가 만들어진다', async () => {
    const tempRoot = path.join(sb.base, 'attachments');
    process.umask(0o400);
    const made = createJobDir({ tempRoot });
    process.umask(umask);
    await made;
    expect(modeOf(tempRoot)).toBe(0o700);
  });

  it('이미 있는 폴더는 다시 만들지 않는다. 서버가 열지 못하는 폴더와 남이 쓸 수 있는 폴더는 거절한다', () => {
    const dir = path.join(sb.base, 'owned');
    mkdirSync(path.join(dir, 'kept'), { recursive: true });
    chmodSync(dir, 0o755);
    ensureOwnedDir(dir);
    expect([modeOf(dir), readdirSync(dir)]).toEqual([0o700, ['kept']]);
    for (const wrong of [0o300, 0o770]) {
      chmodSync(dir, wrong);
      expect(() => ensureOwnedDir(dir)).toThrowError(expect.objectContaining({ code: 'attachment_conversion_failed' }));
      expect(modeOf(dir)).toBe(wrong);
    }
    chmodSync(dir, 0o700);
  });

  it('권한은 연 폴더에 설정한다', async () => {
    pathChmod.calls = [];
    ensureOwnedDir(path.join(sb.base, 'owned'));
    await createJobDir({ tempRoot: path.join(sb.base, 'attachments') });
    expect(pathChmod.calls).toEqual([]);
  });
});
