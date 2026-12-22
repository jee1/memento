import { existsSync, mkdirSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discardDescribeCopy, takeDescribeCopy } from '../attachment-describe-intake.js';
import { describeSpoolRoot, spoolPathFor } from '../attachment-stt-spool.js';
import { createSandbox, type Sandbox } from './test-attachment-fs.js';

const failWrite = vi.hoisted(() => ({ code: null as string | null }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...original,
    open: async (...args: Parameters<typeof original.open>): Promise<FileHandle> => {
      const handle = await original.open(...args);
      if (failWrite.code) handle.writeFile = async () => { throw Object.assign(new Error('write'), { code: failWrite.code }); };
      return handle;
    },
  };
});

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
let sb: Sandbox;
let jobDir: string;
let root: string;

beforeEach(() => {
  sb = createSandbox();
  jobDir = path.join(sb.base, 'job');
  mkdirSync(jobDir);
  root = describeSpoolRoot(path.join(sb.base, 'data', 'memory.db'))!;
});
afterEach(() => {
  failWrite.code = null;
  sb.cleanup();
});

const spooled = () => (existsSync(root) ? readdirSync(root) : []);

describe('그림 설명 사본 받기 (#1937 spec 21.3)', () => {
  it('umask 와 상관없이 0600 으로 사본 폴더에 두고, 버리면 없어진다', async () => {
    writeFileSync(path.join(jobDir, 'describe.jpg'), JPEG, { mode: 0o666 });
    const previous = process.umask(0);
    const copy = await takeDescribeCopy(jobDir, root).finally(() => process.umask(previous));
    const file = spoolPathFor(root, copy.jobId, 'jpg');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(file).size).toBe(JPEG.length);
    discardDescribeCopy(copy);
    expect(spooled()).toEqual([]);
  });

  it('자식이 둔 것이 링크, 폴더, 빈 파일, JPEG 가 아닌 것, 없는 것이면 받지 않는다', async () => {
    const at = path.join(jobDir, 'describe.jpg');
    const secret = path.join(sb.outside, 'secret.jpg');
    writeFileSync(secret, JPEG);
    const refused = () => expect(takeDescribeCopy(jobDir, root)).rejects.toMatchObject({ code: 'attachment_conversion_failed' });
    await refused();
    symlinkSync(secret, at);
    await refused();
    for (const bytes of [Buffer.alloc(0), Buffer.from('%PDF-1.4')]) {
      jobDir = path.join(sb.base, `job-${bytes.length}`);
      mkdirSync(jobDir);
      writeFileSync(path.join(jobDir, 'describe.jpg'), bytes);
      await refused();
    }
    jobDir = path.join(sb.base, 'job-dir');
    mkdirSync(path.join(jobDir, 'describe.jpg'), { recursive: true });
    await refused();
    expect(spooled()).toEqual([]);
  });

  it('쓰다 디스크가 모자라면 attachment_storage_full 이고 사본이 남지 않는다', async () => {
    writeFileSync(path.join(jobDir, 'describe.jpg'), JPEG);
    failWrite.code = 'ENOSPC';
    await expect(takeDescribeCopy(jobDir, root)).rejects.toMatchObject({ code: 'attachment_storage_full' });
    failWrite.code = 'EIO';
    await expect(takeDescribeCopy(jobDir, root)).rejects.toMatchObject({ code: 'attachment_conversion_failed' });
    expect(spooled()).toEqual([]);
  });
});
