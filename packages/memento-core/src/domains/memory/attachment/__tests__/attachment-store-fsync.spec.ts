/** 보관 폴더가 디스크에 내리는 순서 (#1937 spec 10.3, 10.5). fs 호출 사이에 끼어들어야 해서 node:fs 를 감싼다. */
import { existsSync, mkdirSync } from 'node:fs';
import type * as NodeFs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveStoreRoot } from '../attachment-store.js';
import { runAttachmentPurge } from '../attachment-store-purge.js';
import { filesUnder, forget, rows, saveCopy } from './store-test-kit.js';
import { createSandbox, type Sandbox } from './test-attachment-fs.js';
import { openFileDb } from './transcription-test-kit.js';

const hooks = vi.hoisted(() => ({ calls: [] as string[], dirFsyncError: undefined as string | undefined }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof NodeFs>();
  return {
    ...fs,
    fsyncSync: (fd: number) => {
      hooks.calls.push(`fsync ${fs.readlinkSync(`/proc/self/fd/${fd}`)}`);
      if (hooks.dirFsyncError && fs.fstatSync(fd).isDirectory()) throw Object.assign(new Error('fsync'), { code: hooks.dirFsyncError });
      fs.fsyncSync(fd);
    },
    renameSync: (from: string, to: string) => {
      hooks.calls.push(`rename ${to}`);
      fs.renameSync(from, to);
    },
  };
});

let sb: Sandbox;
let db: Database.Database;
let root: string;
beforeEach(async () => {
  sb = createSandbox();
  mkdirSync(path.join(sb.base, 'data'));
  db = await openFileDb(path.join(sb.base, 'data', 'memory.db'));
  root = resolveStoreRoot(db.name)!;
  hooks.calls.length = 0;
  hooks.dirFsyncError = undefined;
});
afterEach(() => {
  if (db.open) db.close();
  sb.cleanup();
});

describe.skipIf(process.platform !== 'linux')('복사본과 표지를 디스크에 내리는 순서', () => {
  it('표지, 하위 폴더, 복사본 이름, 두 글자 폴더, 하위 폴더, 보관 폴더 순서로 내린 뒤 행을 넣는다', async () => {
    const { file, dir } = await saveCopy(db, 'photo');
    const mark = path.join(dir, '.memento-store');
    const steps = hooks.calls.filter((c) => !/^fsync .*\.part$/.test(c));
    expect(steps).toEqual([`rename ${mark}`, `fsync ${dir}`, `rename ${file}`, `fsync ${path.dirname(file)}`, `fsync ${dir}`, `fsync ${root}`]);
    expect(filesUnder(path.join(root, 'tmp'))).toEqual([]);
  });

  it('폴더 fsync 를 받지 않는 마운트면 저장하고, 디스크 오류면 되돌려 행도 복사본도 남기지 않는다', async () => {
    hooks.dirFsyncError = 'EINVAL';
    const { file } = await saveCopy(db, 'photo');
    hooks.dirFsyncError = 'EIO';
    await expect(saveCopy(db, 'other')).rejects.toMatchObject({ code: 'attachment_conversion_failed' });
    expect(rows(db)).toHaveLength(1);
    expect(filesUnder(root).filter((f) => !f.endsWith('.memento-store'))).toEqual([path.relative(root, file)]);
  });

  it('지운 파일을 디스크에 내리지 못하면 행을 남기고, 다음 정리가 다시 내린 뒤 행을 지운다', async () => {
    const { file, memoryId } = await saveCopy(db, 'photo');
    forget(db, memoryId);
    hooks.dirFsyncError = 'EIO';
    expect(await runAttachmentPurge(db)).toBe('undeletable');
    expect([existsSync(file), rows(db).length]).toEqual([false, 1]);
    hooks.dirFsyncError = undefined;
    hooks.calls.length = 0;
    expect(await runAttachmentPurge(db)).toBe('clean');
    expect(rows(db)).toEqual([]);
    expect(hooks.calls).toContain(`fsync ${path.dirname(file)}`);
  });
});
