/**
 * 복사본 보관 폴더의 파일 일이 돌아오지 않을 때의 remember (#1937 단계 3, spec 10.5).
 * 실제 보관 폴더와 파일 DB 를 쓰고, 보관 쪽 node:fs/promises 호출만 가로채 하나를 끝나지 않게 한다. 그림 변환은 가짜다.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mementoConfig } from '../../../../shared/config/index.js';
import type { ToolContext } from '../../../../tools/types.js';
import { filesUnder, rows } from '../../attachment/__tests__/store-test-kit.js';
import { openFileDb } from '../../attachment/__tests__/transcription-test-kit.js';
import { RememberTool } from '../remember-tool.js';
// remember 가 동적으로 불러오는 모듈이다. 타이머를 가짜로 바꾸기 전에 불러 둔다
import '../remember-tool-attachments.js';

/** 보관 쪽 파일 일의 기록. gate 가 돌려준 약속이 끝나야 진짜 일이 돈다 */
const fsLog = vi.hoisted(() => ({
  root: '',
  dbPath: '',
  ops: [] as string[],
  running: 0,
  gated: 0,
  maxRunning: 0,
  opened: 0,
  closed: 0,
  /** 동기로 지운 임시 파일 */
  syncUnlinks: [] as string[],
  failWrite: false,
  gate: null as null | ((name: string) => Promise<void> | undefined),
}));

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  return {
    ...real,
    unlinkSync: (target: string) => {
      if (fsLog.root && String(target).startsWith(fsLog.root)) fsLog.syncUnlinks.push(String(target));
      return real.unlinkSync(target);
    },
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  const through = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
    fsLog.ops.push(name);
    fsLog.running += 1;
    fsLog.maxRunning = Math.max(fsLog.maxRunning, fsLog.running);
    try {
      fsLog.gated += 1;
      await Promise.resolve(fsLog.gate?.(name)).finally(() => { fsLog.gated -= 1; });
      return await run();
    } finally {
      fsLog.running -= 1;
    }
  };
  const inStore = (target: unknown): boolean => !!fsLog.root && String(target).startsWith(fsLog.root);
  const open = async (target: string, ...rest: unknown[]): Promise<FileHandle> => {
    const run = () => (real.open as (...args: unknown[]) => Promise<FileHandle>)(target, ...rest);
    if (!inStore(target)) return run();
    const handle = await through('open', run);
    fsLog.opened += 1;
    for (const name of ['write', 'datasync', 'chmod', 'close'] as const) {
      const original = (handle[name] as (...args: unknown[]) => Promise<unknown>).bind(handle);
      Object.defineProperty(handle, name, {
        value: async (...args: unknown[]) => {
          if (name === 'close' && handle.fd === -1) return;
          const value = await through(name, () => {
            if (name === 'write' && fsLog.failWrite) throw Object.assign(new Error('write'), { code: 'EIO' });
            return original(...args);
          });
          if (name === 'close') fsLog.closed += 1;
          return value;
        },
      });
    }
    return handle;
  };
  return {
    ...real,
    open,
    statfs: (target: string) => through('statfs', () => real.statfs(target)),
    stat: (target: string, ...rest: unknown[]) => {
      const run = () => (real.stat as (...args: unknown[]) => Promise<unknown>)(target, ...rest);
      return target === fsLog.dbPath ? through('stat', run) : run();
    },
    unlink: (target: string) => (inStore(target) ? through('unlink', () => real.unlink(target)) : real.unlink(target)),
  };
});

const convertAttachment = vi.hoisted(() => vi.fn());
vi.mock('../../attachment/attachment-converter.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../attachment/attachment-converter.js')>()),
  convertAttachment,
}));

const realSetTimeout = globalThis.setTimeout;
/** 호출 전체 상한과, 받는 폴더의 멈춤 기준 */
const CALL_MS = 300_000;
const STALL_MS = 10_000;
const TIMEOUT = 'attachment_conversion_timeout';
const MIB = 1024 * 1024;
const png = (fill: number) => Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(64, fill)]);

/** 8kHz 모노 16비트 WAV */
function wav(seconds: number): Buffer {
  const data = Buffer.alloc(8000 * seconds * 2, 1);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVEfmt ', 8, 'latin1');
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(8000, 24);
  head.writeUInt32LE(16_000, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36, 'latin1');
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

const KEYS = ['attachmentsEnabled', 'attachmentInboxDir', 'attachmentStoreMaxBytes', 'attachmentStoreDir', 'sttCommand', 'imageDescribeCommand'] as const;
const saved = { config: Object.fromEntries(KEYS.map((k) => [k, mementoConfig[k]])), dbPath: process.env.DB_PATH };
let base: string;
let db: Database.Database;
let releases: Array<() => void>;
let calls: Call[];

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  base = realpathSync(mkdtempSync(path.join(tmpdir(), 'remember-store-stall-')));
  const inbox = path.join(base, 'inbox');
  mkdirSync(inbox);
  mkdirSync(path.join(base, 'data'));
  writeFileSync(path.join(inbox, 'a.png'), png(1));
  writeFileSync(path.join(inbox, 'b.png'), png(2));
  writeFileSync(path.join(inbox, 'c.wav'), wav(5));
  process.env.DB_PATH = path.join(base, 'data', 'memory.db');
  Object.assign(mementoConfig, {
    attachmentsEnabled: true, attachmentInboxDir: inbox, attachmentStoreMaxBytes: 200 * MIB, attachmentStoreDir: undefined, sttCommand: ['/opt/stt/python', '/opt/stt/stt.py'], imageDescribeCommand: undefined,
  });
  db = await openFileDb(process.env.DB_PATH);
  releases = [];
  calls = [];
  convertAttachment.mockReset();
  convertAttachment.mockResolvedValue({ text: '그림 속 글', converter: 'ocr:fake' });
  Object.assign(fsLog, { root: path.join(base, 'data', 'attachments'), dbPath: db.name, ops: [], maxRunning: 0, opened: 0, closed: 0, syncUnlinks: [], failWrite: false, gate: null });
});

afterEach(async () => {
  fsLog.gate = null;
  releases.forEach((release) => release());
  // 줄은 모듈 하나를 함께 쓴다. 남은 파일 일을 돌려보내야 다음 시험의 줄이 비어 있다
  await until(() => fsLog.running === 0 && calls.every((call) => call.done));
  vi.useRealTimers();
  Object.assign(mementoConfig, saved.config);
  if (saved.dbPath === undefined) delete process.env.DB_PATH;
  else process.env.DB_PATH = saved.dbPath;
  db.close();
  rmSync(base, { recursive: true, force: true });
});

/** 진짜 파일 일이 돌아올 시간을 준다. 가짜 시계는 그대로다 */
const settle = (ms = 20) => new Promise<void>((resolve) => { realSetTimeout(resolve, ms); });

async function until(done: () => boolean, what = '기다리던 일'): Promise<void> {
  for (const end = performance.now() + 4000; performance.now() < end && !done();) await settle(1);
  expect(done(), what).toBe(true);
}

/** 이름이 맞는 nth 번째 파일 일을 끝나지 않게 한다 */
function hang(target: string, nth = 1): { hung: () => boolean; release: () => void } {
  let seen = 0;
  let hung = false;
  let release!: () => void;
  const stuck = new Promise<void>((resolve) => { release = resolve; });
  releases.push(release);
  fsLog.gate = (name) => {
    if (hung || name !== target || (seen += 1) !== nth) return undefined;
    hung = true;
    return stuck;
  };
  return { hung: () => hung, release };
}

interface Call { done: boolean; error?: string }

function remember(paths: string[], content = '본문'): Call {
  const context = { db, services: { attachmentTranscription: { wake: vi.fn(), stop: async () => undefined } } } as unknown as ToolContext;
  const call: Call = { done: false };
  calls.push(call);
  void new RememberTool()
    .handle({ type: 'semantic', content, attachments: paths.map((p) => ({ path: p })) } as never, context)
    .then((result) => Object.assign(call, { done: true, error: result.error }), (error: unknown) => Object.assign(call, { done: true, error: String(error) }));
  return call;
}

const count = (table: string) => (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
const left = () => ({
  memories: count('memory_item'),
  rows: rows(db).length,
  jobs: count('attachment_transcription_job'),
  files: filesUnder(fsLog.root),
  temp: filesUnder(path.join(base, 'data', 'tmp')),
});
const NOTHING = { memories: 0, rows: 0, jobs: 0, files: [], temp: [] };

const IMAGE = ['a.png'];
const SOUND = ['c.wav'];
const STEPS = [
  ['그림: 시작 전 여유 조회', IMAGE, 'statfs', 1],
  ['그림: DB 크기 조회', IMAGE, 'stat', 1],
  ['그림: 폴더를 만들기 전 조회', IMAGE, 'statfs', 3],
  ['그림: 임시 파일 열기', IMAGE, 'open', 1],
  ['그림: 쓰기', IMAGE, 'write', 1],
  ['그림: 권한 정하기', IMAGE, 'chmod', 1],
  ['그림: 디스크에 내리기', IMAGE, 'datasync', 1],
  ['그림: 닫기', IMAGE, 'close', 1],
  ['그림 둘: 둘째의 쓰기', ['a.png', 'b.png'], 'write', 2],
  ['소리: 열기', SOUND, 'open', 1],
  ['소리: 쓰기', SOUND, 'write', 1],
  ['소리: 디스크에 내리기', SOUND, 'datasync', 1],
] as const;

describe('보관 폴더의 파일 일이 돌아오지 않을 때', () => {
  it.each(STEPS)('%s 가 멈추면 호출 전체 상한에서 끝나 변환 차례를 놓고, 늦게 돌아온 일은 아무것도 남기지 않는다', async (_label, paths, name, nth) => {
    const stuck = hang(name, nth);
    const call = remember([...paths]);
    await until(stuck.hung);
    fsLog.syncUnlinks = [];

    // 받는 폴더의 멈춤 기준으로는 끊지 않는다
    await vi.advanceTimersByTimeAsync(STALL_MS * 2);
    await settle();
    expect(call.done).toBe(false);
    await vi.advanceTimersByTimeAsync(CALL_MS - STALL_MS * 2);
    await until(() => call.done);
    expect(call.error).toBe(TIMEOUT);
    // 멈춘 디스크에서 동기로 지우면 서버 전체가 선다
    expect(fsLog.syncUnlinks).toEqual([]);
    expect({ ...left(), files: [] }).toEqual(NOTHING);

    // 보관하지 않는 호출은 같은 변환 차례를 바로 얻는다
    mementoConfig.attachmentStoreMaxBytes = 0;
    const plain = remember(['b.png'], '보관하지 않음');
    await until(() => plain.done);
    expect(plain.error).toBeUndefined();
    mementoConfig.attachmentStoreMaxBytes = 200 * MIB;

    stuck.release();
    await until(() => fsLog.running === 0 && fsLog.opened === fsLog.closed && left().files.length === 0);
    await settle();
    expect(left()).toEqual({ ...NOTHING, memories: 1 });

    const again = remember([...paths]);
    await until(() => again.done);
    expect(again.error).toBeUndefined();
    expect(rows(db)).toHaveLength(paths.length);
  });

  it('여러 호출이 겹쳐도 멈춘 파일 일은 하나이고, 저마다의 상한에서 끝난다', async () => {
    const stuck = hang('write');
    const first = remember(['a.png']);
    await until(stuck.hung);
    await vi.advanceTimersByTimeAsync(CALL_MS / 2);
    const later = [remember(['b.png'], '둘째'), remember(['c.wav'], '셋째')];
    await settle();
    await vi.advanceTimersByTimeAsync(CALL_MS / 2);
    await until(() => first.done);
    expect([first.error, ...later.map((c) => c.done)]).toEqual([TIMEOUT, false, false]);
    await vi.advanceTimersByTimeAsync(CALL_MS / 2);
    await until(() => later.every((c) => c.done));
    expect(later.map((c) => c.error)).toEqual([TIMEOUT, TIMEOUT]);
    expect(fsLog.maxRunning).toBe(1);
    stuck.release();
    await until(() => fsLog.running === 0 && fsLog.opened === fsLog.closed);
    await settle();
    expect(left()).toEqual(NOTHING);
  });

  it('파일 일마다 20초가 걸려도 돌아오면 저장된다', async () => {
    fsLog.gate = () => new Promise((resolve) => { setTimeout(resolve, 20_000); });
    const call = remember(['a.png']);
    for (let waited = 0; waited < CALL_MS && !call.done; waited += 1000) {
      await vi.advanceTimersByTimeAsync(1000);
      await settle(3);
      await until(() => fsLog.running === fsLog.gated);
    }
    await until(() => call.done);
    expect(call.error).toBeUndefined();
    expect([count('memory_item'), rows(db).length]).toEqual([1, 1]);
  });

  it('실패한 뒤 임시 파일 지우기가 멈추면 1초만 기다려 답하고, 돌아오면 지운다', async () => {
    fsLog.failWrite = true;
    const stuck = hang('unlink');
    const call = remember(['a.png']);
    await until(stuck.hung);
    await settle();
    expect(call.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    await until(() => call.done);
    expect(call.error).toBe('attachment_conversion_failed');
    expect(left()).toMatchObject({ memories: 0, rows: 0 });
    stuck.release();
    await until(() => left().files.length === 0);
    expect(left()).toEqual(NOTHING);
  });
});
