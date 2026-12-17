import { chmodSync, existsSync, mkdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AttachmentError } from '../attachment-errors.js';
import {
  createWorkDir,
  ensureSpoolRoot,
  hasSpoolFile,
  jobIdOfEntry,
  listSpoolEntries,
  removeJobFiles,
  resolveSpoolRoot,
  spoolPathFor,
  workDirFor,
} from '../attachment-stt-spool.js';
import { createSandbox, type Sandbox } from './test-attachment-fs.js';

let sb: Sandbox;
let root: string;
let previousUmask: number;

beforeEach(() => {
  sb = createSandbox();
  root = resolveSpoolRoot(path.join(sb.base, 'data', 'memory.db'))!;
  previousUmask = process.umask(0o000);
});
afterEach(() => {
  process.umask(previousUmask);
  sb.cleanup();
});

const mode = (p: string) => statSync(p).mode & 0o777;

describe('attachment-stt-spool', () => {
  it('뿌리는 <DB 폴더>/tmp/stt-spool, DB 폴더가 없는 지정이면 없음', () => {
    expect(root).toBe(path.join(sb.base, 'data', 'tmp', 'stt-spool'));
    expect(resolveSpoolRoot(':memory:')).toBeNull();
    expect(resolveSpoolRoot('')).toBeNull();
    expect(resolveSpoolRoot('file:x.db?mode=memory')).toBeNull();
  });

  it('umask 와 상관없이 뿌리와 작업 폴더를 0700 으로 만든다', () => {
    const dir = createWorkDir(root, 'abc');
    expect(dir).toBe(workDirFor(root, 'abc'));
    expect(mode(root)).toBe(0o700);
    expect(mode(dir)).toBe(0o700);
  });

  it('서버 사용자의 뿌리가 0755 로 넓어졌으면 0700 으로 좁힌 뒤 쓰고 목록도 본다 (#2109)', () => {
    mkdirSync(root, { recursive: true });
    chmodSync(root, 0o755);
    writeFileSync(path.join(root, 'x.wav'), 'a');
    expect(listSpoolEntries(root).map((e) => e.name)).toEqual(['x.wav']);
    expect(mode(root)).toBe(0o700);
    chmodSync(root, 0o755);
    ensureSpoolRoot(root);
    expect(mode(root)).toBe(0o700);
  });

  it('그룹이나 남이 쓸 수 있던 뿌리와 남의 뿌리는 좁히지 않고 거절한다 (#2109)', () => {
    mkdirSync(root, { recursive: true });
    chmodSync(root, 0o775);
    writeFileSync(path.join(root, 'x.wav'), 'a');
    expect(() => ensureSpoolRoot(root)).toThrow(AttachmentError);
    expect(listSpoolEntries(root)).toEqual([]);
    expect(mode(root)).toBe(0o775);
    chmodSync(root, 0o755);
    const uid = vi.spyOn(process, 'getuid').mockReturnValue(process.getuid!() + 1);
    try {
      expect(() => ensureSpoolRoot(root)).toThrow(AttachmentError);
      expect(listSpoolEntries(root)).toEqual([]);
    } finally {
      uid.mockRestore();
    }
    expect(mode(root)).toBe(0o755);
  });

  it('chmod 가 먹지 않는 마운트면 넓은 뿌리에 쓰지 않는다 (#2109)', () => {
    mkdirSync(root, { recursive: true });
    chmodSync(root, 0o755);
    writeFileSync(path.join(root, 'x.wav'), 'a');
    // 모듈의 이름 있는 가져오기까지 바꾸려면 CommonJS 객체를 고친 뒤 syncBuiltinESMExports 를 부른다.
    const fs = createRequire(import.meta.url)('node:fs') as typeof import('node:fs');
    const original = fs.fchmodSync;
    fs.fchmodSync = () => undefined;
    syncBuiltinESMExports();
    try {
      expect(() => ensureSpoolRoot(root)).toThrow(AttachmentError);
      expect(listSpoolEntries(root)).toEqual([]);
    } finally {
      fs.fchmodSync = original;
      syncBuiltinESMExports();
    }
    expect(mode(root)).toBe(0o755);
  });

  it('뿌리가 링크이면 쓰지 않고 목록도 비우며 링크 너머의 권한을 바꾸지 않는다', () => {
    const elsewhere = path.join(path.dirname(root), 'elsewhere');
    mkdirSync(elsewhere, { recursive: true, mode: 0o755 });
    chmodSync(elsewhere, 0o755);
    writeFileSync(path.join(elsewhere, 'x.wav'), 'a');
    symlinkSync(elsewhere, root);
    expect(() => ensureSpoolRoot(root)).toThrow(AttachmentError);
    expect(listSpoolEntries(root)).toEqual([]);
    expect(mode(elsewhere)).toBe(0o755);
  });

  it('작업 파일 지우기는 사본 확장자와 작업 폴더를 지우고, 두 번 불러도 된다', () => {
    createWorkDir(root, 'abc');
    writeFileSync(spoolPathFor(root, 'abc', 'flac'), 'fLaC');
    writeFileSync(spoolPathFor(root, 'other', 'wav'), 'RIFF');
    expect(hasSpoolFile(root, 'abc', 'flac')).toBe(true);
    removeJobFiles(root, 'abc');
    removeJobFiles(root, 'abc');
    expect(hasSpoolFile(root, 'abc', 'flac')).toBe(false);
    expect(existsSync(workDirFor(root, 'abc'))).toBe(false);
    expect(hasSpoolFile(root, 'other', 'wav')).toBe(true);
    expect(listSpoolEntries(root).map((e) => e.name)).toEqual(['other.wav']);
  });

  it('작업 id 모양이 아니면 경로를 만들지 않고 지우지도 않는다', () => {
    expect(() => spoolPathFor(root, '../x', 'wav')).toThrow(AttachmentError);
    expect(() => workDirFor(root, 'a/b')).toThrow(AttachmentError);
    ensureSpoolRoot(root);
    writeFileSync(path.join(sb.base, 'data', 'keep.wav'), 'a');
    removeJobFiles(root, '../keep');
    expect(existsSync(path.join(sb.base, 'data', 'keep.wav'))).toBe(true);
  });

  it('뿌리가 다른 폴더를 가리키는 링크면 그 안의 같은 이름을 지우지 않는다', () => {
    const elsewhere = path.join(sb.base, 'elsewhere');
    mkdirSync(elsewhere, { mode: 0o700 });
    chmodSync(elsewhere, 0o700);
    writeFileSync(path.join(elsewhere, 'abc.wav'), 'a');
    mkdirSync(path.dirname(root), { recursive: true });
    symlinkSync(elsewhere, root);
    removeJobFiles(root, 'abc');
    expect(existsSync(path.join(elsewhere, 'abc.wav'))).toBe(true);
    expect(listSpoolEntries(root)).toEqual([]);
  });

  it('항목 이름에서 작업 id 를 읽는다', () => {
    expect(jobIdOfEntry('abc.wav')).toBe('abc');
    expect(jobIdOfEntry('work-abc')).toBe('abc');
    expect(jobIdOfEntry('abc.wav.part')).toBe('abc');
    expect(jobIdOfEntry('.hidden')).toBeNull();
  });
});
