/** 보관 폴더가 디스크에 내리는 순서와 두 DB 의 동시 첫 저장 (#1937 spec 10.3, 10.5). fs 호출 사이에 끼어들어야 해서 node:fs 를 감싼다. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type * as NodeFs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readStoreMark, resolveStoreRoot } from '../attachment-store.js';
import { filesUnder, rows, saveCopy } from './store-test-kit.js';
import { createSandbox, type Sandbox } from './test-attachment-fs.js';
import { openFileDb } from './transcription-test-kit.js';

const hooks = vi.hoisted(() => ({ calls: [] as string[], beforeLink: undefined as undefined | (() => void) }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof NodeFs>();
  return {
    ...fs,
    fsyncSync: (fd: number) => {
      hooks.calls.push(`fsync ${fs.readlinkSync(`/proc/self/fd/${fd}`)}`);
      fs.fsyncSync(fd);
    },
    renameSync: (from: string, to: string) => {
      hooks.calls.push(`rename ${to}`);
      fs.renameSync(from, to);
    },
    linkSync: (from: string, to: string) => {
      hooks.beforeLink?.();
      fs.linkSync(from, to);
      hooks.calls.push(`link ${to}`);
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
  hooks.beforeLink = undefined;
});
afterEach(() => {
  if (db.open) db.close();
  sb.cleanup();
});

describe.skipIf(process.platform !== 'linux')('복사본과 표지를 디스크에 내리는 순서', () => {
  it('표지, 보관 폴더, 복사본 이름, 두 글자 폴더 순서로 내린 뒤 행을 넣는다', async () => {
    const { file } = await saveCopy(db, 'photo');
    const mark = path.join(root, '.memento-store');
    const steps = hooks.calls.filter((c) => !c.includes('.part'));
    expect(steps).toEqual([`link ${mark}`, `fsync ${root}`, `rename ${file}`, `fsync ${path.dirname(file)}`, `fsync ${root}`]);
    expect(filesUnder(path.join(root, 'tmp'))).toEqual([]);
  });

  it('표지를 놓기 직전에 다른 DB 가 표지를 만들었으면 덮지 않고 저장은 된다', async () => {
    const mark = path.join(root, '.memento-store');
    hooks.beforeLink = () => writeFileSync(mark, '../other.db\n');
    const { file } = await saveCopy(db, 'photo');
    expect(readFileSync(mark, 'utf8')).toBe('../other.db\n');
    expect([existsSync(file), rows(db).length, readStoreMark(root, db.name)]).toEqual([true, 1, 'mismatch']);
  });

  it('하드 링크를 못 쓰는 마운트에서도 표지를 만들고, 그 사이 생긴 표지는 덮지 않는다', async () => {
    const deny = () => { throw Object.assign(new Error('no links'), { code: 'EPERM' }); };
    hooks.beforeLink = deny;
    await saveCopy(db, 'photo');
    expect(readStoreMark(root, db.name)).toBe('match');

    const shared = path.join(sb.base, 'shared');
    const other = await openFileDb(path.join(sb.base, 'data', 'other.db'));
    hooks.beforeLink = () => { writeFileSync(path.join(shared, '.memento-store'), 'first.db\n'); deny(); };
    await saveCopy(other, 'photo', { root: shared });
    expect(readFileSync(path.join(shared, '.memento-store'), 'utf8')).toBe('first.db\n');
    other.close();
  });
});
