/** 복사본 내려받기 (#1937 spec 10.7). 파일 DB, 실제 보관 폴더 */
import { chmodSync, mkdirSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mementoConfig } from '../../../../shared/config/index.js';
import { logger } from '../../../../shared/utils/logger.js';
import { openAttachmentDownload, type AttachmentDownload } from '../attachment-download.js';
import { runAttachmentPurge } from '../attachment-store-purge.js';
import { forget, rows, saveCopy, shaOf } from './store-test-kit.js';
import { createSandbox, type Sandbox } from './test-attachment-fs.js';
import { openFileDb } from './transcription-test-kit.js';

/** 파일을 연 직후에 시험이 끼어드는 자리 */
const hook = vi.hoisted(() => ({
  opened: 0,
  beforeOpen: null as (() => void) | null,
  afterOpen: null as (() => void) | null,
  /** 멈춘 디스크 흉내: 열기가 이것을 기다린다 */
  hang: null as Promise<void> | null,
  handle: null as { fd: number } | null,
}));
vi.mock('../attachment-store.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../attachment-store.js')>();
  return {
    ...original,
    openStoredCopy: async (...args: Parameters<typeof original.openStoredCopy>) => {
      hook.opened += 1;
      hook.beforeOpen?.();
      const handle = await original.openStoredCopy(...args);
      hook.handle = handle;
      await hook.hang;
      hook.afterOpen?.();
      return handle;
    },
  };
});

const KEYS = ['attachmentsEnabled', 'attachmentInboxDir', 'attachmentStoreMaxBytes', 'attachmentStoreDir', 'dbPath'] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, mementoConfig[k]]));
const EIO = Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO', syscall: 'read' });
const UNKNOWN = '22222222-2222-4222-8222-222222222222';

let sb: Sandbox;
let db: Database.Database;

beforeEach(async () => {
  Object.assign(hook, { opened: 0, afterOpen: null, beforeOpen: null, hang: null, handle: null });
  sb = createSandbox();
  mkdirSync(path.join(sb.base, 'data'));
  const dbPath = path.join(sb.base, 'data', 'memory.db');
  db = await openFileDb(dbPath);
  Object.assign(mementoConfig, { attachmentsEnabled: true, attachmentInboxDir: sb.inbox, attachmentStoreMaxBytes: 1024 * 1024, attachmentStoreDir: undefined, dbPath });
});
afterEach(() => {
  vi.restoreAllMocks();
  Object.assign(mementoConfig, saved);
  if (db.open) db.close();
  sb.cleanup();
});

type Ready = Extract<AttachmentDownload, { kind: 'ready' }>;

async function ready(id: string): Promise<Ready> {
  const got = await openAttachmentDownload(db, id);
  if (got.kind !== 'ready') throw new Error(`ready 가 아니라 ${got.kind}`);
  return got;
}

async function bytesOf(download: Ready): Promise<Buffer> {
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of download.chunks()) chunks.push(chunk);
  } finally {
    download.close();
  }
  return Buffer.concat(chunks);
}

describe.skipIf(process.platform === 'win32')('복사본 내려받기', () => {
  it('파일의 바이트를 그대로 주고 이름, 종류, 크기를 알린다', async () => {
    const photo = Buffer.alloc(700_001, 'photo-');
    const { sha256 } = await saveCopy(db, photo);
    const got = await ready(rows(db)[0]!.id);
    expect(got).toMatchObject({ fileName: `${sha256.slice(0, 12)}.png`, mediaType: 'image/png', sizeBytes: photo.length });
    expect(shaOf(await bytesOf(got))).toBe(sha256);
  });

  it('지운 기억, 없는 id, id 모양이 아닌 글은 모두 not_found 이고 파일을 열지 않는다', async () => {
    const { memoryId } = await saveCopy(db, 'photo');
    const { id } = rows(db)[0]!;
    for (const odd of [UNKNOWN, '', '../../etc/passwd', id.toUpperCase(), `${id}/`, `${id}\n`, `${id}.png`, "' OR 1=1 --"]) {
      expect(await openAttachmentDownload(db, odd), odd).toEqual({ kind: 'not_found' });
    }
    forget(db, memoryId);
    expect(await openAttachmentDownload(db, id)).toEqual({ kind: 'not_found' });
    expect(hook.opened).toBe(0);
  });

  it('보관을 끈 뒤에도 남은 복사본은 내려받는다', async () => {
    await saveCopy(db, 'photo');
    Object.assign(mementoConfig, { attachmentsEnabled: false, attachmentStoreMaxBytes: 0 });
    expect((await bytesOf(await ready(rows(db)[0]!.id))).toString()).toBe('photo');
  });

  it('복사본 표가 없는 DB 는 not_found 다', async () => {
    db.exec('DROP TABLE memory_attachment');
    expect(await openAttachmentDownload(db, UNKNOWN)).toEqual({ kind: 'not_found' });
  });

  it('파일을 지우거나 크기를 바꾸면 not_found 다', async () => {
    const { file } = await saveCopy(db, 'photo');
    const { id } = rows(db)[0]!;
    truncateSync(file, 2);
    expect(await openAttachmentDownload(db, id)).toEqual({ kind: 'not_found' });
    rmSync(file);
    expect(await openAttachmentDownload(db, id)).toEqual({ kind: 'not_found' });
  });

  it('하위 폴더만 다른 행이 둘이면 어느 id 로 물어도 파일이 있는 행을 준다', async () => {
    await saveCopy(db, 'photo');
    const first = rows(db)[0]!;
    const sibling = '11111111-1111-4111-8111-111111111111';
    db.prepare(
      `INSERT INTO memory_attachment SELECT ?, memory_id, role, source_sha256, sha256, ?, media_type, size_bytes, created_at FROM memory_attachment`,
    ).run(sibling, 'f'.repeat(32));
    for (const id of [first.id, sibling]) expect((await bytesOf(await ready(id))).toString()).toBe('photo');
  });

  it('파일이나 그 위 폴더를 링크로 바꾸면 거절한다. 확인한 뒤에 바꿔도 같다', async () => {
    const { file, dir } = await saveCopy(db, 'photo');
    const { id } = rows(db)[0]!;
    const away = path.join(sb.base, 'away');
    for (const target of [file, path.dirname(file), dir]) {
      const swap = (): void => {
        renameSync(target, away);
        symlinkSync(away, target);
      };
      const restore = (): void => {
        rmSync(target);
        renameSync(away, target);
      };
      swap();
      expect(await openAttachmentDownload(db, id), target).toEqual({ kind: 'not_found' });
      restore();
      hook.beforeOpen = swap;
      expect(await openAttachmentDownload(db, id), target).toEqual({ kind: 'not_found' });
      hook.beforeOpen = null;
      restore();
    }
    expect((await bytesOf(await ready(id))).toString()).toBe('photo');
  });

  it('여는 사이 기억을 지우면 not_found, 서버가 DB 를 닫으면 unavailable 이다', async () => {
    const { memoryId } = await saveCopy(db, 'photo');
    const { id } = rows(db)[0]!;
    hook.afterOpen = () => forget(db, memoryId);
    expect(await openAttachmentDownload(db, id)).toEqual({ kind: 'not_found' });
    db.prepare('UPDATE memory_item SET is_deleted = 0 WHERE id = ?').run(memoryId);
    hook.afterOpen = () => db.close();
    expect(await openAttachmentDownload(db, id)).toEqual({ kind: 'unavailable' });
  });

  it('받는 중에 정리가 파일을 지워도 끝까지 준다', async () => {
    const photo = Buffer.alloc(900_000, 'abc');
    const { memoryId, file } = await saveCopy(db, photo);
    const got = await ready(rows(db)[0]!.id);
    const chunks: Buffer[] = [];
    for await (const chunk of got.chunks()) {
      if (chunks.length === 0) {
        forget(db, memoryId);
        expect(await runAttachmentPurge(db)).toBe('clean');
        expect(() => truncateSync(file, 0)).toThrow(/ENOENT/);
      }
      chunks.push(chunk);
    }
    got.close();
    expect(chunks.length).toBeGreaterThan(1);
    expect(shaOf(Buffer.concat(chunks))).toBe(shaOf(photo));
  });

  it('받는 중에 파일이 짧아지면 모자란 채로 끝난 척하지 않고 던진다', async () => {
    const { file } = await saveCopy(db, Buffer.alloc(900_000, 'abc'));
    const got = await ready(rows(db)[0]!.id);
    await expect((async () => {
      for await (const _chunk of got.chunks()) truncateSync(file, 10);
    })()).rejects.toThrow();
    got.close();
  });

  it('첫 조각을 읽지 못하면 ready 가 아니라 unavailable 이고 연 파일을 닫는다', async () => {
    await saveCopy(db, 'photo');
    hook.afterOpen = () => {
      (hook.handle as unknown as { read: () => Promise<never> }).read = () => Promise.reject(EIO);
    };
    expect(await openAttachmentDownload(db, rows(db)[0]!.id)).toEqual({ kind: 'unavailable' });
    await vi.waitFor(() => expect(hook.handle!.fd).toBe(-1));
  });

  it.skipIf(process.getuid?.() === 0)('폴더나 파일을 읽지 못하면 없는 것이 아니라 unavailable 이다', async () => {
    const { file, dir } = await saveCopy(db, 'photo');
    const { id } = rows(db)[0]!;
    for (const [target, mode] of [[dir, 0o700], [file, 0o600]] as const) {
      chmodSync(target, 0o000);
      try {
        expect(await openAttachmentDownload(db, id), target).toEqual({ kind: 'unavailable' });
      } finally {
        chmodSync(target, mode);
      }
    }
  });

  it('연 뒤의 재확인이 던져도 연 파일을 닫는다', async () => {
    await saveCopy(db, 'photo');
    const { id } = rows(db)[0]!;
    hook.afterOpen = () => db.exec('DROP TABLE memory_attachment');
    const got = await openAttachmentDownload(db, id).catch((error: unknown) => error);
    expect(got).not.toMatchObject({ kind: 'ready' });
    await vi.waitFor(() => expect(hook.handle!.fd).toBe(-1));
  });

  it.skipIf(process.getuid?.() === 0)('받는 폴더를 읽지 못해 겹침을 확인하지 못하면 열지 않고 까닭을 로그에 남긴다', async () => {
    await saveCopy(db, 'photo');
    const locked = path.join(sb.base, 'locked');
    mkdirSync(path.join(locked, 'inbox'), { recursive: true });
    mementoConfig.attachmentInboxDir = path.join(locked, 'inbox');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    chmodSync(locked, 0o000);
    try {
      expect(await openAttachmentDownload(db, rows(db)[0]!.id)).toEqual({ kind: 'unavailable' });
    } finally {
      chmodSync(locked, 0o700);
    }
    expect(hook.opened).toBe(0);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('겹치는지 확인하지 못해'), expect.anything());
  });

  it('보관 폴더가 받는 폴더와 겹치면 파일을 열지 않고 unavailable 이다', async () => {
    const { root } = await saveCopy(db, 'photo');
    const { id } = rows(db)[0]!;
    mementoConfig.attachmentInboxDir = root;
    writeFileSync(path.join(root, 'own.png'), 'mine');
    expect(await openAttachmentDownload(db, id)).toEqual({ kind: 'unavailable' });
    expect(hook.opened).toBe(0);
  });

  it('받는 쪽이 먼저 끊으면 파일을 열지 않는다', async () => {
    await saveCopy(db, 'photo');
    expect(await openAttachmentDownload(db, rows(db)[0]!.id, AbortSignal.abort())).toEqual({ kind: 'unavailable' });
    expect(hook.opened).toBe(0);
  });

  it('여는 일이 돌아오지 않아도 받는 쪽이 끊으면 바로 끝나고, 늦게 열린 파일은 닫는다', async () => {
    await saveCopy(db, 'photo');
    let release!: () => void;
    hook.hang = new Promise<void>((resolve) => { release = resolve; });
    const client = new AbortController();
    const pending = openAttachmentDownload(db, rows(db)[0]!.id, client.signal);
    await vi.waitFor(() => expect(hook.handle).not.toBeNull());
    client.abort();
    expect(await pending).toEqual({ kind: 'unavailable' });
    expect(hook.handle!.fd).toBeGreaterThan(0);
    release();
    await vi.waitFor(() => expect(hook.handle!.fd).toBe(-1));
  });
});
