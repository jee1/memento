import { chmodSync, existsSync, mkdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AttachmentError } from '../attachment-errors.js';
import {
  createWorkDir,
  describeSpoolRoot,
  ensureSpoolRoot,
  listSpoolEntries,
  removeJobFiles,
  removeWorkDir,
  spoolPathFor,
  workDirFor,
} from '../attachment-stt-spool.js';
import { createSandbox, type Sandbox } from './test-attachment-fs.js';

/** 그림 설명 사본 폴더 (#1937 spec 21.3): <DB 폴더>/tmp/describe-spool/<DB 파일 이름>. 두 단계 모두 서버 사용자의 0700 폴더여야 한다 */
let sb: Sandbox;
let root: string;
let parent: string;
let previousUmask: number;

beforeEach(() => {
  sb = createSandbox();
  root = describeSpoolRoot(path.join(sb.base, 'data', 'memory.db'))!;
  parent = path.dirname(root);
  previousUmask = process.umask(0o000);
});
afterEach(() => {
  process.umask(previousUmask);
  sb.cleanup();
});

const mode = (p: string) => statSync(p).mode & 0o777;

describe('describe-spool', () => {
  it('DB 파일마다 하위 폴더를 두고, DB 폴더가 없는 지정이면 없음', () => {
    expect(root).toBe(path.join(sb.base, 'data', 'tmp', 'describe-spool', 'memory.db'));
    expect(describeSpoolRoot(path.join(sb.base, 'data', 'other.db'))).toBe(path.join(parent, 'other.db'));
    expect(describeSpoolRoot(':memory:')).toBeNull();
    expect(describeSpoolRoot('')).toBeNull();
    expect(describeSpoolRoot('file:x.db?mode=memory')).toBeNull();
  });

  it('링크로 연 DB 도 실제 파일과 같은 폴더를 쓴다', () => {
    const file = path.join(sb.base, 'data', 'memory.db');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, '');
    const alias = path.join(sb.base, 'alias.db');
    symlinkSync(file, alias);
    expect(describeSpoolRoot(alias)).toBe(describeSpoolRoot(file));
  });

  it('umask 와 상관없이 두 단계 모두 0700 으로 만든다', () => {
    ensureSpoolRoot(root);
    expect([mode(parent), mode(root)]).toEqual([0o700, 0o700]);
  });

  it('부모가 남이 쓸 수 있는 폴더면 만들지도 읽지도 지우지도 않는다', () => {
    ensureSpoolRoot(root);
    const copy = spoolPathFor(root, 'a', 'jpg');
    writeFileSync(copy, 'x');
    chmodSync(parent, 0o777);
    expect(() => ensureSpoolRoot(root)).toThrow(AttachmentError);
    expect(listSpoolEntries(root)).toEqual([]);
    expect(removeJobFiles(root, 'a')).toBe(false);
    expect(existsSync(copy)).toBe(true);
  });

  it('부모가 링크면 가리키는 폴더의 같은 이름을 건드리지 않는다', () => {
    const elsewhere = path.join(sb.base, 'elsewhere');
    mkdirSync(path.join(elsewhere, 'memory.db'), { recursive: true, mode: 0o700 });
    writeFileSync(path.join(elsewhere, 'memory.db', 'a.jpg'), 'x');
    mkdirSync(path.dirname(parent), { recursive: true });
    symlinkSync(elsewhere, parent);
    expect(() => ensureSpoolRoot(root)).toThrow(AttachmentError);
    expect(removeJobFiles(root, 'a')).toBe(false);
    expect(existsSync(path.join(elsewhere, 'memory.db', 'a.jpg'))).toBe(true);
  });

  it('다시 돌릴 작업은 작업 폴더만 지우고 사본을 남긴다. 끝난 작업은 둘 다 지운다', () => {
    createWorkDir(root, 'a');
    writeFileSync(spoolPathFor(root, 'a', 'jpg'), 'x');
    removeWorkDir(root, 'a');
    expect(existsSync(workDirFor(root, 'a'))).toBe(false);
    expect(existsSync(spoolPathFor(root, 'a', 'jpg'))).toBe(true);
    expect(removeJobFiles(root, 'a')).toBe(true);
    expect(listSpoolEntries(root)).toEqual([]);
  });
});
