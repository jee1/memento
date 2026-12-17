import { chmodSync, existsSync, mkdirSync, readdirSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AttachmentError } from '../attachment-errors.js';
import {
  createJobDir,
  removeJobDir,
  resolveAttachmentTempRoot,
  sweepStaleTemp,
  writeJobFile,
} from '../attachment-temp.js';
import { createSandbox, type Sandbox } from './test-attachment-fs.js';

let sb: Sandbox;
let tempRoot: string;
let previousUmask: number;

beforeEach(() => {
  sb = createSandbox();
  tempRoot = resolveAttachmentTempRoot(path.join(sb.base, 'data', 'memory.db'));
  previousUmask = process.umask(0o000);
});
afterEach(() => {
  process.umask(previousUmask);
  sb.cleanup();
});

const mode = (p: string) => statSync(p).mode & 0o777;

async function rejection(promise: Promise<unknown>): Promise<AttachmentError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AttachmentError);
    return error as AttachmentError;
  }
  throw new Error('expected rejection');
}

describe('임시 뿌리와 변환 폴더', () => {
  it('뿌리는 <DB 폴더>/tmp/attachments 이고 umask 000 에서도 0700 이다', async () => {
    expect(tempRoot).toBe(path.join(sb.base, 'data', 'tmp', 'attachments'));
    const dir = await createJobDir({ tempRoot });
    expect(mode(tempRoot)).toBe(0o700);
    expect(mode(dir)).toBe(0o700);
    expect(path.dirname(dir)).toBe(tempRoot);
    expect(path.basename(dir)).toMatch(/^job-[A-Za-z0-9]{6}$/);
    expect((await createJobDir({ tempRoot })) === dir).toBe(false);
  });

  it('이미 있는 0700 뿌리는 그대로 쓴다', async () => {
    mkdirSync(tempRoot, { recursive: true, mode: 0o700 });
    chmodSync(tempRoot, 0o700);
    await expect(createJobDir({ tempRoot })).resolves.toContain(tempRoot);
  });

  it('서버 사용자의 뿌리가 0755 로 넓어졌으면 0700 으로 좁힌 뒤 쓴다 (#2109)', async () => {
    mkdirSync(tempRoot, { recursive: true });
    chmodSync(tempRoot, 0o755);
    const dir = await createJobDir({ tempRoot });
    expect(mode(tempRoot)).toBe(0o700);
    expect(path.dirname(dir)).toBe(tempRoot);
  });

  it('뿌리가 링크이면 거절한다', async () => {
    mkdirSync(path.dirname(tempRoot), { recursive: true });
    mkdirSync(path.join(sb.base, 'elsewhere'), { mode: 0o700 });
    symlinkSync(path.join(sb.base, 'elsewhere'), tempRoot);
    expect((await rejection(createJobDir({ tempRoot }))).code).toBe('attachment_conversion_failed');
    expect(readdirSync(path.join(sb.base, 'elsewhere'))).toEqual([]);
  });
});

describe('writeJobFile, removeJobDir', () => {
  it('파일은 0600 이고 같은 이름으로 다시 쓰면 거절한다', async () => {
    const dir = await createJobDir({ tempRoot });
    const file = await writeJobFile(dir, Buffer.from('bytes'));
    expect(path.dirname(file)).toBe(dir);
    expect(mode(file)).toBe(0o600);
    expect((await rejection(writeJobFile(dir, Buffer.from('x')))).code).toBe('attachment_conversion_failed');
  });

  it('미리 놓인 링크를 따라가 쓰지 않는다', async () => {
    const dir = await createJobDir({ tempRoot });
    const target = path.join(sb.outside, 'victim.txt');
    writeFileSync(target, 'keep');
    symlinkSync(target, path.join(dir, 'input.bin'));
    await rejection(writeJobFile(dir, Buffer.from('overwrite')));
    expect(statSync(target).size).toBe(4);
  });

  it('이름에 경로 구분자를 허용하지 않는다', async () => {
    const dir = await createJobDir({ tempRoot });
    for (const name of ['../x', 'a/b', '', '..']) {
      await rejection(writeJobFile(dir, Buffer.from('x'), name));
    }
  });

  it('변환 폴더를 내용째 지우고, 뿌리 밖 폴더는 지우지 않는다', async () => {
    const dir = await createJobDir({ tempRoot });
    await writeJobFile(dir, Buffer.from('x'));
    await removeJobDir(dir, { tempRoot });
    expect(existsSync(dir)).toBe(false);
    await removeJobDir(dir, { tempRoot });
    await rejection(removeJobDir(sb.outside, { tempRoot }));
    await rejection(removeJobDir(tempRoot, { tempRoot }));
    expect(existsSync(sb.outside)).toBe(true);
    expect(existsSync(tempRoot)).toBe(true);
  });
});

describe('sweepStaleTemp', () => {
  const age = (p: string, ms: number) => {
    const t = new Date(Date.now() - ms);
    utimesSync(p, t, t);
  };

  it('1시간 지난 항목만 지우고 지운 수를 돌려준다', async () => {
    const stale = await createJobDir({ tempRoot });
    await writeJobFile(stale, Buffer.from('x'));
    const fresh = await createJobDir({ tempRoot });
    writeFileSync(path.join(tempRoot, 'loose.bin'), 'x');
    age(stale, 2 * 3_600_000);
    age(path.join(tempRoot, 'loose.bin'), 3_600_001);
    expect(await sweepStaleTemp(undefined, { tempRoot })).toBe(2);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(path.join(tempRoot, 'loose.bin'))).toBe(false);
  });

  it('기준 시간을 바꾸면 그 기준으로 지운다', async () => {
    const dir = await createJobDir({ tempRoot });
    age(dir, 5_000);
    expect(await sweepStaleTemp(10_000, { tempRoot })).toBe(0);
    expect(await sweepStaleTemp(1_000, { tempRoot })).toBe(1);
  });

  it('뿌리가 없으면 만들지 않고 0 을 돌려준다', async () => {
    expect(await sweepStaleTemp(undefined, { tempRoot })).toBe(0);
    expect(existsSync(path.dirname(tempRoot))).toBe(false);
  });

  it('서버 사용자의 뿌리가 넓어졌으면 0700 으로 좁히고 정리한다 (#2109)', async () => {
    mkdirSync(tempRoot, { recursive: true });
    chmodSync(tempRoot, 0o755);
    const stale = path.join(tempRoot, 'old');
    mkdirSync(stale);
    age(stale, 2 * 3_600_000);
    expect(await sweepStaleTemp(undefined, { tempRoot })).toBe(1);
    expect(mode(tempRoot)).toBe(0o700);
    expect(existsSync(stale)).toBe(false);
  });

  it('그룹이나 남이 쓸 수 있던 뿌리는 좁히지 않고 거절한다 (#2109)', async () => {
    mkdirSync(tempRoot, { recursive: true });
    chmodSync(tempRoot, 0o775);
    const error = await rejection(createJobDir({ tempRoot }));
    expect(error.code).toBe('attachment_conversion_failed');
    expect(error.message).not.toContain(sb.base);
    expect((await rejection(sweepStaleTemp(undefined, { tempRoot }))).code).toBe('attachment_conversion_failed');
    expect(mode(tempRoot)).toBe(0o775);
    expect(readdirSync(tempRoot)).toEqual([]);
  });

  it('chmod 가 먹지 않는 마운트면 넓은 뿌리에 쓰지 않는다 (#2109)', async () => {
    mkdirSync(tempRoot, { recursive: true });
    chmodSync(tempRoot, 0o755);
    const probe = await open(tempRoot, 'r');
    const chmodNoop = vi.spyOn(Object.getPrototypeOf(probe) as FileHandle, 'chmod').mockResolvedValue(undefined);
    await probe.close();
    try {
      expect((await rejection(createJobDir({ tempRoot }))).code).toBe('attachment_conversion_failed');
      expect((await rejection(sweepStaleTemp(undefined, { tempRoot }))).code).toBe('attachment_conversion_failed');
    } finally {
      chmodNoop.mockRestore();
    }
    expect(readdirSync(tempRoot)).toEqual([]);
  });

  it('남의 뿌리는 좁히지 않고 거절한다 (#2109)', async () => {
    mkdirSync(tempRoot, { recursive: true });
    chmodSync(tempRoot, 0o755);
    const uid = vi.spyOn(process, 'getuid').mockReturnValue(process.getuid!() + 1);
    try {
      expect((await rejection(createJobDir({ tempRoot }))).code).toBe('attachment_conversion_failed');
      expect((await rejection(sweepStaleTemp(undefined, { tempRoot }))).code).toBe('attachment_conversion_failed');
    } finally {
      uid.mockRestore();
    }
    expect(mode(tempRoot)).toBe(0o755);
  });

  it('뿌리가 링크이면 정리하지 않고 거절하며 링크 너머의 권한을 바꾸지 않는다', async () => {
    const elsewhere = path.join(sb.base, 'elsewhere');
    mkdirSync(elsewhere, { mode: 0o755 });
    chmodSync(elsewhere, 0o755);
    const stale = path.join(elsewhere, 'old');
    mkdirSync(stale);
    age(stale, 2 * 3_600_000);
    mkdirSync(path.dirname(tempRoot), { recursive: true });
    symlinkSync(elsewhere, tempRoot);
    expect((await rejection(sweepStaleTemp(undefined, { tempRoot }))).code).toBe('attachment_conversion_failed');
    expect(existsSync(stale)).toBe(true);
    expect(mode(elsewhere)).toBe(0o755);
  });

  it(':memory: 와 file: DB 는 임시 폴더를 만들지도 지우지도 않는다', async () => {
    const cwd = process.cwd();
    for (const dbPath of [':memory:', 'file:test?mode=memory']) {
      vi.stubEnv('DB_PATH', dbPath);
      expect(await sweepStaleTemp()).toBe(0);
      expect(() => resolveAttachmentTempRoot()).toThrow(AttachmentError);
    }
    vi.unstubAllEnvs();
    expect(existsSync(path.join(cwd, 'tmp', 'attachments'))).toBe(false);
  });
});
