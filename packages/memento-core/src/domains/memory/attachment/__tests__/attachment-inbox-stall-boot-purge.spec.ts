/**
 * 받는 폴더가 멈췄을 때 기동 검사, 복사본 정리, 종료, wipe_memory (#2153).
 * 실제 폴더와 파일 DB 를 쓰고, 받는 폴더에 닿는 realpath 와 stat 만 가로채 돌아오지 않게 하거나 오류를 낸다. 그림 변환은 가짜다.
 */
import { chmodSync, existsSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mementoConfig } from '../../../../shared/config/index.js';
import { logger } from '../../../../shared/utils/logger.js';
import type { ToolContext } from '../../../../tools/types.js';
import { RememberTool } from '../../remember/remember-tool.js';
import { WipeMemoryTool } from '../../tools/wipe-memory-tool.js';
import { initAttachmentsAtBoot } from '../attachment-boot.js';
import { AttachmentInboxUnsafeError } from '../attachment-errors.js';
import { openInboxAttachment } from '../attachment-path-guard.js';
import { startAttachmentStore } from '../attachment-store-boot.js';
import { runAttachmentPurge } from '../attachment-store-purge.js';
import { createJobDir, resolveAttachmentTempRoot } from '../attachment-temp.js';
import { fingerprint, forget, modeOf, rows, saveCopy } from './store-test-kit.js';
import { createSandbox, put, type Sandbox } from './test-attachment-fs.js';
import { openFileDb } from './transcription-test-kit.js';

/** gate 가 돌려준 약속이 끝나야 받는 폴더의 진짜 일이 돈다 */
const inboxFs = vi.hoisted(() => ({ root: '', calls: 0, held: 0, running: 0, gate: null as null | (() => Promise<void>) }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  const gated = (name: 'realpath' | 'stat') => async (target: string, ...rest: unknown[]) => {
    const run = () => (real[name] as (...args: unknown[]) => Promise<unknown>)(target, ...rest);
    if (!inboxFs.root || !String(target).startsWith(inboxFs.root)) return run();
    inboxFs.calls += 1;
    inboxFs.running += 1;
    try {
      if (inboxFs.gate) {
        inboxFs.held += 1;
        await inboxFs.gate().finally(() => { inboxFs.held -= 1; });
      }
      return await run();
    } finally {
      inboxFs.running -= 1;
    }
  };
  return { ...real, realpath: gated('realpath'), stat: gated('stat') };
});

vi.mock('../attachment-converter.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../attachment-converter.js')>()),
  convertAttachment: async () => ({ text: '그림 속 글', converter: 'ocr:fake' }),
}));

const realSetTimeout = globalThis.setTimeout;
const LIMIT_MS = 10_000;
const saved = { ...mementoConfig };
const savedDbPath = process.env.DB_PATH;
let sb: Sandbox;
let db: Database.Database;
let comeBack: () => void;
let warn: ReturnType<typeof vi.spyOn>;
let stderr: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  sb = createSandbox();
  mkdirSync(path.join(sb.base, 'data'));
  put(path.join(sb.inbox, 'a.png'), 'photo');
  Object.assign(mementoConfig, {
    attachmentsEnabled: true,
    attachmentInboxDir: sb.inbox,
    attachmentStoreMaxBytes: 1024 * 1024,
    attachmentStoreDir: undefined,
    diagnosticsLogDir: path.join(sb.base, 'diagnostics'),
  });
  process.env.DB_PATH = path.join(sb.base, 'data', 'memory.db');
  db = await openFileDb(process.env.DB_PATH);
  Object.assign(inboxFs, { root: sb.inbox, calls: 0, held: 0, running: 0, gate: null });
  comeBack = () => undefined;
  warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
  stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(async () => {
  await returned();
  vi.useRealTimers();
  vi.restoreAllMocks();
  Object.assign(mementoConfig, saved);
  if (savedDbPath === undefined) delete process.env.DB_PATH;
  else process.env.DB_PATH = savedDbPath;
  if (db.open) db.close();
  sb.cleanup();
});

/** 받는 폴더에 닿는 일이 comeBack 까지 돌아오지 않는다 */
function stall(): void {
  const gate = new Promise<void>((resolve) => {
    comeBack = () => { inboxFs.gate = null; resolve(); };
  });
  inboxFs.gate = () => gate;
}

/** 진짜 파일 일이 도는 동안 기다린다. 가짜 시계는 그대로다 */
async function until(done: () => boolean, ms = 4000): Promise<void> {
  for (const end = performance.now() + ms; performance.now() < end && !done();) await new Promise<void>((resolve) => { realSetTimeout(resolve, 1); });
}

/** 받는 폴더의 일 하나가 멈춘 채 잡힐 때까지 */
async function held(): Promise<void> {
  await until(() => inboxFs.held > 0);
  expect(inboxFs.held).toBe(1);
}

/** 폴더가 돌아와 밀린 일이 끝날 때까지 */
async function returned(): Promise<void> {
  comeBack();
  await until(() => inboxFs.running === 0);
  await new Promise<void>((resolve) => { realSetTimeout(resolve, 20); });
}

/** 가짜 시계로 ms 안에 끝나면 그 결과, 아니면 'pending' */
async function within<T>(pending: Promise<T>, ms: number): Promise<T | 'pending' | Error> {
  let result: T | 'pending' | Error = 'pending';
  pending.then((value) => { result = value; }, (error: Error) => { result = error; });
  if (ms > 0) {
    await until(() => result !== 'pending' || inboxFs.held > 0);
    await vi.advanceTimersByTimeAsync(ms);
  }
  await until(() => result !== 'pending');
  return result;
}

/** 지울 차례가 된 복사본 하나. 폴더 권한을 넓혀 두어 정리가 폴더를 만졌는지 드러낸다 */
async function deadCopy() {
  const copy = await saveCopy(db, 'photo');
  forget(db, copy.memoryId);
  chmodSync(copy.root, 0o755);
  chmodSync(copy.dir, 0o755);
  const state = () => ({ files: fingerprint(copy.root), rows: rows(db), modes: [copy.root, copy.dir].map(modeOf), inbox: fingerprint(sb.inbox) });
  return { ...copy, state };
}

async function wipe(id: string) {
  const result = await new WipeMemoryTool().handle({ id, dry_run: false, zero_fill: true }, { db, services: {} as any, agentId: 'admin' } as ToolContext);
  return JSON.parse(result.content[0].text);
}

const bootLines = () => stderr.mock.calls.map(([line]: any[]) => String(line)).filter((line: string) => line.startsWith('[CONFIG WARN]'));

describe.skipIf(process.platform === 'win32')('멈춘 받는 폴더: 기동', () => {
  it('상한까지만 기다린 뒤 경로 없는 경고 한 줄을 남기고 기동한다', async () => {
    stall();
    expect(await within(initAttachmentsAtBoot(), LIMIT_MS)).toBeUndefined();
    expect(bootLines()).toHaveLength(1);
    expect(bootLines()[0]).not.toContain(sb.base);
  });

  it('확인하지 못했어도 적힌 경로만으로 겹치면 기동을 멈춘다', async () => {
    Object.assign(mementoConfig, { attachmentStoreDir: path.join(sb.inbox, 'copies') });
    stall();
    expect(await within(initAttachmentsAtBoot(), LIMIT_MS)).toBeInstanceOf(AttachmentInboxUnsafeError);
  });

  it('끝내라는 신호가 오면 상한을 기다리지 않는다', async () => {
    stall();
    const stopping = new AbortController();
    const boot = initAttachmentsAtBoot({ signal: stopping.signal });
    await held();
    stopping.abort();
    expect(await within(boot, 0)).toBeUndefined();
    expect(bootLines()).toEqual([]);
  });

  it.each([
    ['정적 경로', () => ({ staticRoot: () => path.join(sb.base, 'link', 'static') })],
    ['보관 폴더', () => {
      Object.assign(mementoConfig, { attachmentStoreDir: path.join(sb.base, 'link', 'copies') });
      return {};
    }],
  ])('기동 뒤 첫 첨부가, 링크 너머로 받는 폴더와 겹친 %s 를 거절한다', async (_label, configure) => {
    symlinkSync(sb.inbox, path.join(sb.base, 'link'));
    const options = configure();
    stall();
    expect(await within(initAttachmentsAtBoot(options), LIMIT_MS)).toBeUndefined();
    await expect(openInboxAttachment('a.png')).rejects.toMatchObject({ code: 'attachment_inbox_not_responding' });

    await returned();
    await expect(openInboxAttachment('a.png')).rejects.toMatchObject({ code: 'attachment_inbox_missing' });
  });

  it('확인하지 못한 기동은 임시 폴더의 옛 항목을 지우지 않는다', async () => {
    const stale = await createJobDir();
    writeFileSync(path.join(stale, 'x'), 'x');
    const old = new Date(Date.now() - 2 * 3_600_000);
    utimesSync(stale, old, old);
    stall();
    expect(await within(initAttachmentsAtBoot(), LIMIT_MS)).toBeUndefined();
    expect(existsSync(stale)).toBe(true);
  });

  it('첫 첨부는 받는 폴더가 임시 폴더 안이 아닌지 확인한 뒤에만 임시 폴더를 정리한다', async () => {
    const real = path.join(resolveAttachmentTempRoot(), 'in');
    const original = put(path.join(real, 'a.png'), 'photo');
    chmodSync(path.dirname(real), 0o700);
    const old = new Date(Date.now() - 2 * 3_600_000);
    utimesSync(real, old, old);
    const link = path.join(sb.base, 'in-link');
    symlinkSync(real, link);
    mementoConfig.attachmentInboxDir = inboxFs.root = link;
    stall();
    expect(await within(initAttachmentsAtBoot(), LIMIT_MS)).toBeUndefined();
    await returned();

    const context = { db, services: {}, agentId: 'admin' } as unknown as ToolContext;
    const result = await new RememberTool().handle({ type: 'semantic', content: '본문', attachments: [{ path: 'a.png' }] } as never, context);
    expect(result.error).toBe('attachment_inbox_missing');
    expect(existsSync(original)).toBe(true);
  });

  it('확인하지 못한 기동 뒤 첫 첨부가 성공하면 그때 임시 폴더의 옛 항목을 지운다', async () => {
    put(path.join(sb.inbox, 'a.png'), Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(1024, 7)]));
    const stale = await createJobDir();
    writeFileSync(path.join(stale, 'x'), 'x');
    const old = new Date(Date.now() - 2 * 3_600_000);
    utimesSync(stale, old, old);
    stall();
    expect(await within(initAttachmentsAtBoot(), LIMIT_MS)).toBeUndefined();
    expect(existsSync(stale)).toBe(true);
    await returned();

    const context = { db, services: {}, agentId: 'admin' } as unknown as ToolContext;
    const result = await new RememberTool().handle({ type: 'semantic', content: '본문', attachments: [{ path: 'a.png' }] } as never, context);
    expect(result.error).toBeUndefined();
    expect(existsSync(stale)).toBe(false);
  });
});

describe.skipIf(process.platform === 'win32')('멈춘 받는 폴더: 복사본 정리', () => {
  it('겹치는지 확인하지 못하면 파일, 행, 폴더 권한을 그대로 두고 미루며, 폴더가 돌아온 뒤의 정리가 지운다', async () => {
    const copy = await deadCopy();
    const before = copy.state();
    stall();
    expect(await within(runAttachmentPurge(db), LIMIT_MS)).toBe('deferred');
    expect(copy.state()).toEqual(before);

    await returned();
    expect(copy.state()).toEqual(before);
    expect(await runAttachmentPurge(db)).toBe('clean');
    expect(existsSync(copy.file)).toBe(false);
    expect(rows(db)).toEqual([]);
  });

  it('멈춘 동안 여러 번 불러도 받는 폴더의 새 파일 일은 없다', async () => {
    await deadCopy();
    stall();
    expect(await within(runAttachmentPurge(db), LIMIT_MS)).toBe('deferred');
    for (let i = 0; i < 5; i += 1) expect(await within(runAttachmentPurge(db), 0)).toBe('deferred');
    expect(inboxFs.calls).toBe(1);
  });

  it.each(['ENOTCONN', 'EIO', 'EACCES'])('받는 폴더가 %s 를 내도 겹치지 않는다고 보지 않는다', async (code) => {
    const copy = await deadCopy();
    const before = copy.state();
    inboxFs.gate = () => Promise.reject(Object.assign(new Error(code), { code }));
    expect(await runAttachmentPurge(db)).toBe('deferred');
    expect(copy.state()).toEqual(before);
    expect(warn.mock.calls.map(([, meta]: any[]) => meta?.code)).toContain('attachment_store_deferred');
  });

  it('받는 폴더가 아직 없으면 전처럼 지운다', async () => {
    const copy = await deadCopy();
    rmSync(sb.inbox, { recursive: true });
    expect(await runAttachmentPurge(db)).toBe('clean');
    expect(existsSync(copy.file)).toBe(false);
  });

  it.each([
    ['DB 가 닫혔으면', () => db.close()],
    ['다른 트랜잭션이 열렸으면', () => db.exec('BEGIN')],
  ])('확인을 기다리는 사이 %s 늦게 돌아온 정리가 아무것도 건드리지 않는다', async (_label, change) => {
    const copy = await deadCopy();
    const files = fingerprint(copy.root);
    stall();
    const purge = runAttachmentPurge(db);
    await held();
    change();
    comeBack();
    expect(await within(purge, 0)).toBe('deferred');
    expect(fingerprint(copy.root)).toEqual(files);
    expect([copy.root, copy.dir].map(modeOf)).toEqual([0o755, 0o755]);
    if (db.open) db.exec('ROLLBACK');
  });

  it('DB 옆 폴더에 들어가지 못해도 받는 폴더와 보관 폴더를 확인했으면 지운다', async () => {
    const copy = await deadCopy();
    inboxFs.root = path.join(sb.base, 'data', 'backups');
    inboxFs.gate = () => Promise.reject(Object.assign(new Error('EACCES'), { code: 'EACCES' }));
    expect(await runAttachmentPurge(db)).toBe('clean');
    expect(inboxFs.calls).toBeGreaterThan(0);
    expect(existsSync(copy.file)).toBe(false);
  });

  it('첫 정리를 미뤘어도 폴더가 돌아온 차례에 기억이 가리키지 않는 파일의 수를 한 번 알린다', async () => {
    const copy = await saveCopy(db, 'photo');
    mkdirSync(path.join(copy.dir, 'ab'), { recursive: true, mode: 0o700 });
    put(path.join(copy.dir, 'ab', `${'ab'.repeat(32)}.png`), 'x');
    const codes = () => warn.mock.calls.map(([, detail]: any[]) => detail?.code);
    inboxFs.gate = () => Promise.reject(Object.assign(new Error('EACCES'), { code: 'EACCES' }));
    const handle = await startAttachmentStore(db, 20);
    await until(() => codes().includes('attachment_store_deferred'));
    inboxFs.gate = null;
    await until(() => codes().includes('attachment_store_rowless'));
    const calls = inboxFs.calls;
    await until(() => inboxFs.calls > calls + 1);
    await handle!.stop();
    expect(codes()).toEqual(['attachment_store_deferred', 'attachment_store_rowless']);
  });

  it('보관을 끈 설치에서 옛 보관 폴더가 멈추면 정리만 미루고 받는 폴더의 첨부는 연다', async () => {
    const copy = await deadCopy();
    const before = copy.state();
    mementoConfig.attachmentStoreMaxBytes = 0;
    inboxFs.root = copy.root;
    stall();
    expect(await within(runAttachmentPurge(db), LIMIT_MS)).toBe('deferred');
    expect(copy.state()).toEqual(before);
    const opened = await openInboxAttachment('a.png');
    await opened.handle.close();
    await returned();
    expect(await runAttachmentPurge(db)).toBe('clean');
  });
});

describe.skipIf(process.platform === 'win32')('멈춘 받는 폴더: 종료와 wipe_memory', () => {
  it('stop 은 상한을 기다리지 않고 끝나고, 늦게 돌아온 일은 닫힌 DB 와 파일에 닿지 않는다', async () => {
    const copy = await deadCopy();
    const files = fingerprint(copy.root);
    stall();
    const handle = await startAttachmentStore(db);
    await held();
    expect(await within(handle!.stop(), 0)).toBeUndefined();
    db.close();

    await returned();
    expect(fingerprint(copy.root)).toEqual(files);
    expect([copy.root, copy.dir].map(modeOf)).toEqual([0o755, 0o755]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('wipe_memory 는 지운 결과와 남은 복사본 수를 답하고, 멈춤이 확인된 뒤에는 바로 답한다', async () => {
    const [first, second] = [await saveCopy(db, '1'), await saveCopy(db, '2')];
    stall();
    expect(await within(wipe(first.memoryId), LIMIT_MS)).toMatchObject({ success: true, purged_count: 1, attachment_copies_left: 1 });
    expect(await within(wipe(second.memoryId), 0)).toMatchObject({ success: true, purged_count: 1, attachment_copies_left: 1 });
    expect([first, second].map((c) => existsSync(c.file))).toEqual([true, true]);
  });

  it('wipe_memory 가 기다리는 사이 DB 가 닫혀도 지웠다고 답한다', async () => {
    const { memoryId } = await saveCopy(db, '1');
    stall();
    const reply = wipe(memoryId);
    await held();
    db.close();
    expect(await within(reply, LIMIT_MS)).toMatchObject({ success: true, purged_count: 1, attachment_copies_left: 1, wal_checkpoint: 'skipped' });
  });
});
