/**
 * 받는 폴더가 멈췄을 때 첨부를 붙인 remember (#2149).
 * 실제 받는 폴더와 파일 DB 를 쓰고, 받는 폴더에 닿는 node:fs/promises 호출만 가로채 하나를 끝나지 않게 한다. 그림 변환은 가짜다.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mementoConfig } from '../../../../shared/config/index.js';
import type { ToolContext } from '../../../../tools/types.js';
import { openFileDb } from '../../attachment/__tests__/transcription-test-kit.js';
import { inboxStep } from '../../attachment/attachment-inbox-lane.js';
import { attachmentViewsForOrigins } from '../../attachment/attachment-read-view.js';
import { RememberTool } from '../remember-tool.js';
// remember 가 동적으로 불러오는 모듈이다. 타이머를 가짜로 바꾸기 전에 불러 둔다
import '../remember-tool-attachments.js';

type OpName = 'realpath' | 'lstat' | 'stat' | 'open' | 'read' | 'close';

/** 받는 폴더에 닿는 파일 일의 기록. gate 가 돌려준 약속이 끝나야 진짜 일이 돈다 */
const fsLog = vi.hoisted(() => ({
  inbox: '',
  ops: [] as string[],
  running: 0,
  /** gate 에 걸려 아직 진짜로 돌지 않은 일 */
  gated: 0,
  maxRunning: 0,
  opened: 0,
  closed: 0,
  gate: null as null | ((name: string, nth: number) => Promise<void> | undefined),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  const through = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
    fsLog.ops.push(name);
    fsLog.running += 1;
    fsLog.maxRunning = Math.max(fsLog.maxRunning, fsLog.running);
    try {
      fsLog.gated += 1;
      await Promise.resolve(fsLog.gate?.(name, fsLog.ops.length)).finally(() => { fsLog.gated -= 1; });
      return await run();
    } finally {
      fsLog.running -= 1;
    }
  };
  const inInbox = (target: unknown): boolean => !!fsLog.inbox && String(target).startsWith(fsLog.inbox);
  const onPath = (name: 'realpath' | 'lstat' | 'stat') => (target: string, ...rest: unknown[]) => {
    const run = () => (real[name] as (...args: unknown[]) => Promise<unknown>)(target, ...rest);
    return inInbox(target) ? through(name, run) : run();
  };
  const open = async (target: string, ...rest: unknown[]): Promise<FileHandle> => {
    const run = () => (real.open as (...args: unknown[]) => Promise<FileHandle>)(target, ...rest);
    if (!inInbox(target)) return run();
    const handle = await through('open', run);
    fsLog.opened += 1;
    for (const name of ['stat', 'read', 'close'] as const) {
      const original = (handle[name] as (...args: unknown[]) => Promise<unknown>).bind(handle);
      Object.defineProperty(handle, name, {
        value: async (...args: unknown[]) => {
          if (name === 'close' && handle.fd === -1) return;
          const value = await through(name, () => original(...args));
          if (name === 'close') fsLog.closed += 1;
          return value;
        },
      });
    }
    return handle;
  };
  return { ...real, realpath: onPath('realpath'), lstat: onPath('lstat'), stat: onPath('stat'), open };
});

const convertAttachment = vi.hoisted(() => vi.fn());
vi.mock('../../attachment/attachment-converter.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../attachment/attachment-converter.js')>()),
  convertAttachment,
}));

const realSetTimeout = globalThis.setTimeout;
const LIMIT_MS = 10_000;
const CODE = 'attachment_inbox_not_responding';
const png = (bytes: number) => Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(bytes, 7)]);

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

const saved = {
  attachmentsEnabled: mementoConfig.attachmentsEnabled,
  attachmentInboxDir: mementoConfig.attachmentInboxDir,
  sttCommand: mementoConfig.sttCommand,
};
const savedDbPath = process.env.DB_PATH;
let base: string;
let inbox: string;
let db: Database.Database;
let releases: Array<() => void>;
let calls: Call[];

/** 받는 폴더를 새로 만든다. 안전 검사 판정이 폴더마다 5초 남아, 새 폴더여야 그 검사의 파일 일까지 돈다 */
function newInbox(): void {
  inbox = mkdtempSync(path.join(base, 'inbox-'));
  mkdirSync(path.join(inbox, 'dir'));
  symlinkSync(path.join(inbox, 'dir'), path.join(inbox, 'link'));
  writeFileSync(path.join(inbox, 'a.png'), png(200 * 1024));
  writeFileSync(path.join(inbox, 'dir', 'b.png'), png(1024));
  writeFileSync(path.join(inbox, 'c.wav'), wav(20));
  mementoConfig.attachmentInboxDir = inbox;
  Object.assign(fsLog, { inbox, ops: [], maxRunning: 0, opened: 0, closed: 0, gate: null });
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  base = realpathSync(mkdtempSync(path.join(tmpdir(), 'remember-stall-')));
  mkdirSync(path.join(base, 'data'));
  process.env.DB_PATH = path.join(base, 'data', 'memory.db');
  Object.assign(mementoConfig, { attachmentsEnabled: true, sttCommand: ['/opt/stt/python', '/opt/stt/stt.py'] });
  db = await openFileDb(process.env.DB_PATH);
  releases = [];
  calls = [];
  convertAttachment.mockReset();
  convertAttachment.mockResolvedValue({ text: '그림 속 글', converter: 'ocr:fake' });
  newInbox();
});

afterEach(async () => {
  fsLog.gate = null;
  releases.forEach((release) => release());
  // 줄은 모듈 하나를 함께 쓴다. 남은 파일 일을 돌려보내야 다음 시험의 줄이 비어 있다
  await vi.advanceTimersByTimeAsync(LIMIT_MS);
  await until(() => fsLog.running === 0 && calls.every((call) => call.done));
  vi.useRealTimers();
  Object.assign(mementoConfig, saved);
  if (savedDbPath === undefined) delete process.env.DB_PATH;
  else process.env.DB_PATH = savedDbPath;
  db.close();
  rmSync(base, { recursive: true, force: true });
});

/** 진짜 파일 일이 돌아올 시간을 준다. 가짜 시계는 그대로다 */
const settle = (ms = 20) => new Promise<void>((resolve) => { realSetTimeout(resolve, ms); });

async function until(done: () => boolean, what = '기다리던 일'): Promise<void> {
  for (const end = performance.now() + 4000; performance.now() < end && !done();) await settle(1);
  expect(done(), what).toBe(true);
}

/** 고른 파일 일 하나를 끝나지 않게 한다 */
function hangWhen(match: (name: string, nth: number) => boolean): { hung: () => boolean; release: () => void } {
  let hung = false;
  let release!: () => void;
  const stuck = new Promise<void>((resolve) => { release = resolve; });
  releases.push(release);
  fsLog.gate = (name, nth) => {
    if (hung || !match(name, nth)) return undefined;
    hung = true;
    return stuck;
  };
  return { hung: () => hung, release };
}

/** 가짜 시계를 1초 넘기고, 풀린 파일 일이 진짜로 끝나기를 기다린다. PC 가 바빠도 느린 디스크가 멈춤으로 보이지 않는다 */
async function tick(): Promise<void> {
  await vi.advanceTimersByTimeAsync(1000);
  await settle(3);
  await until(() => fsLog.running === fsLog.gated);
}

const nthRead = (n: number) => {
  let reads = 0;
  return (name: string) => name === 'read' && (reads += 1) === n;
};

interface Call { done: boolean; error?: string; attachmentIndex?: unknown }

/** worker 가 있으면 소리를 받는 길(ingestWithAudio), 없으면 하나씩 바꾸는 길(ingestConvertOnly)이다 */
function remember(paths: string[], worker: boolean): Call {
  const context = { db, services: worker ? { attachmentTranscription: { wake: vi.fn(), stop: async () => undefined } } : {} } as unknown as ToolContext;
  const call: Call = { done: false };
  calls.push(call);
  void new RememberTool()
    .handle({ type: 'semantic', content: '본문', attachments: paths.map((p) => ({ path: p })) } as never, context)
    .then((result) => {
      const text = (result.content?.[0] as { text?: string } | undefined)?.text ?? '{}';
      Object.assign(call, { done: true, error: result.error, attachmentIndex: /"attachment_index":\s*(\d+)/.exec(text)?.[1] });
    }, (error: unknown) => Object.assign(call, { done: true, error: String(error) }));
  return call;
}

const count = (table: string) => (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
const filesIn = (...parts: string[]) => {
  const dir = path.join(base, 'data', 'tmp', ...parts);
  return existsSync(dir) ? readdirSync(dir) : [];
};
function expectNothingLeft(): void {
  expect({
    memories: count('memory_item'),
    copies: count('memory_attachment'),
    transcriptions: count('attachment_transcription_job'),
    descriptions: count('attachment_description_job'),
    temp: filesIn('attachments'),
    spool: filesIn('stt-spool'),
  }).toEqual({ memories: 0, copies: 0, transcriptions: 0, descriptions: 0, temp: [], spool: [] });
}

const WAYS = [
  { way: '받아쓰기가 없는 설치', worker: false },
  { way: '받아쓰기가 있는 설치', worker: true },
];

describe.each(WAYS)('멈춘 받는 폴더: $way', ({ worker }) => {
  it.each([
    ['열기', () => (name: string) => name === 'open'],
    ['읽기 가운데', () => nthRead(3)],
  ] as const)('%s 가 끝나지 않으면 상한에서 오류로 끝나고 아무것도 남지 않는다', async (_label, match) => {
    const stuck = hangWhen(match());
    const call = remember(['a.png'], worker);
    await until(stuck.hung);

    await vi.advanceTimersByTimeAsync(LIMIT_MS - 1);
    await settle();
    expect(call.done).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await until(() => call.done);
    expect(call).toMatchObject({ done: true, error: CODE });
    expectNothingLeft();
  });

  it('첨부 둘을 여는 동안 어느 파일 일이 멈춰도 같은 오류로 끝난다', async () => {
    const paths = ['link/b.png', 'a.png'];
    const probe = remember(paths, worker);
    await until(() => probe.done);
    expect(probe.error).toBeUndefined();
    db.exec('DELETE FROM memory_item');
    const steps = [...fsLog.ops];
    expect(steps.length).toBeGreaterThan(20);

    for (const [i, name] of steps.entries()) {
      if (name === 'close') continue;
      newInbox();
      const stuck = hangWhen((_name, nth) => nth === i + 1);
      const call = remember(paths, worker);
      await until(stuck.hung);
      await vi.advanceTimersByTimeAsync(LIMIT_MS);
      await until(() => call.done, `${i + 1}번째 ${name}`);
      expect(call, `${i + 1}번째 ${name}`).toMatchObject({ done: true, error: CODE });
      expectNothingLeft();
      stuck.release();
      await until(() => fsLog.running === 0 && fsLog.opened === fsLog.closed);
    }
  }, 60_000);

  it('늦게 돌아온 열기의 핸들을 닫고, 그 뒤의 remember 는 저장된다', async () => {
    const stuck = hangWhen((name) => name === 'open');
    const call = remember(['a.png'], worker);
    await until(stuck.hung);
    await vi.advanceTimersByTimeAsync(LIMIT_MS);
    await until(() => call.done);

    stuck.release();
    await until(() => fsLog.opened === 1 && fsLog.closed === 1);
    expectNothingLeft();

    const again = remember(['a.png'], worker);
    await until(() => again.done);
    expect(again.error).toBeUndefined();
    expect(count('memory_item')).toBe(1);
  });

  it('여러 번 불러도 멈춘 파일 일은 하나이고, 멈춘 뒤의 호출은 파일에 닿지 않고 바로 끝난다', async () => {
    const stuck = hangWhen((name) => name === 'open');
    const calls = Array.from({ length: 5 }, () => remember(['a.png'], worker));
    await until(stuck.hung);
    await vi.advanceTimersByTimeAsync(LIMIT_MS);
    await until(() => calls.every((c) => c.done));
    expect(calls.map((c) => c.error)).toEqual(Array(5).fill(CODE));
    expect(fsLog.maxRunning).toBe(1);

    const before = fsLog.ops.length;
    const late = remember(['a.png'], worker);
    await until(() => late.done);
    expect(late.error).toBe(CODE);
    expect(fsLog.ops.length).toBe(before);
    expectNothingLeft();
  });

  it('조각마다 오래 걸려도 계속 읽히는 파일은 저장된다', async () => {
    fsLog.gate = (name) => (name === 'read' ? new Promise((resolve) => setTimeout(resolve, LIMIT_MS / 2)) : undefined);
    const call = remember(['a.png'], worker);
    let waited = 0;
    for (; waited < 200_000 && !call.done; waited += 1000) {
      await tick();
    }
    await until(() => call.done);
    expect(call).toMatchObject({ done: true, error: undefined });
    expect(waited).toBeGreaterThan(LIMIT_MS * 2);
    expect(count('memory_item')).toBe(1);
  });

  it('파일 일마다 오래 걸려 여는 데만 300초를 넘기면 호출 전체 상한에서 끝난다', async () => {
    fsLog.gate = (name) => (name === 'close' ? undefined : new Promise((resolve) => setTimeout(resolve, LIMIT_MS - 1000)));
    const call = remember(Array(5).fill('link/b.png'), worker);
    let waited = 0;
    for (; waited < 400_000 && !call.done; waited += 1000) {
      await tick();
    }
    expect(call).toMatchObject({ done: true, error: 'attachment_conversion_timeout' });
    // 도구 상한(호출 상한 + 30초)보다 먼저 까닭이 있는 오류로 끝나야 한다
    expect(waited).toBeLessThan(330_000);
    expectNothingLeft();
  });

  it('첨부를 읽다 멈춘 동안에도 위치 조회는 답한다', async () => {
    const stuck = hangWhen((name) => name === 'open');
    remember(['a.png'], worker);
    await until(stuck.hung);

    const origin = JSON.stringify({ attachments: [{ kind: 'image', sha256: 'a'.repeat(64), size_bytes: 1032, path: 'dir/b.png' }] });
    const views = await attachmentViewsForOrigins([{ id: 'm1', originSource: origin }], new Set(['m1']));
    expect(views.get('m1')?.[0]?.state).toBe('present');
  });
});

describe('멈춘 받는 폴더: 소리', () => {
  it('빨리 읽히는 큰 녹음은 큰 조각으로 읽는다', async () => {
    writeFileSync(path.join(inbox, 'long.wav'), wav(600));
    const call = remember(['long.wav'], true);
    await until(() => call.done);
    expect(call.error).toBeUndefined();
    // 9.2MB 를 64KB 씩 읽으면 146번이다
    expect(fsLog.ops.filter((name) => name === 'read').length).toBeLessThan(60);
  });

  it('다른 호출의 파일 일을 기다린 시간은 느린 읽기로 세지 않는다', async () => {
    writeFileSync(path.join(inbox, 'long.wav'), wav(600));
    let clock = 0;
    const now = vi.spyOn(performance, 'now').mockImplementation(() => clock);
    try {
      const call = remember(['long.wav'], true);
      while (!call.done) {
        await inboxStep(async () => {
          await settle(1);
          clock += 2000;
        });
      }
      expect(call.error).toBeUndefined();
    } finally {
      now.mockRestore();
    }
    expect(fsLog.ops.filter((name) => name === 'read').length).toBeLessThan(60);
  });

  it('사본을 뜨는 가운데 멈추면 사본도 작업도 기억도 남지 않는다', async () => {
    const stuck = hangWhen(nthRead(3));
    const call = remember(['c.wav'], true);
    await until(stuck.hung);
    expect(filesIn('stt-spool')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(LIMIT_MS);
    await until(() => call.done);
    expect(call).toMatchObject({ done: true, error: CODE, attachmentIndex: '1' });
    expectNothingLeft();
  });

  it('조각마다 오래 걸려도 계속 읽히면 저장된다', async () => {
    fsLog.gate = (name) => (name === 'read' ? new Promise((resolve) => setTimeout(resolve, LIMIT_MS / 2)) : undefined);
    const call = remember(['c.wav'], true);
    for (let waited = 0; waited < 200_000 && !call.done; waited += 1000) {
      await tick();
    }
    await until(() => call.done);
    expect(call).toMatchObject({ done: true, error: undefined });
    expect(count('attachment_transcription_job')).toBe(1);
  });
});
