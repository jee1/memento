import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mementoConfig } from '../../../../shared/config/index.js';
import { startAttachmentStore, type AttachmentStoreHandle } from '../attachment-store-boot.js';
import { fingerprint, forget, modeOf, saveCopy } from './store-test-kit.js';
import { createSandbox, type Sandbox } from './test-attachment-fs.js';
import { openFileDb, waitFor } from './transcription-test-kit.js';

const saved = { ...mementoConfig };
let sb: Sandbox;
let db: Database.Database;
let handle: AttachmentStoreHandle | null = null;

beforeEach(async () => {
  sb = createSandbox();
  mkdirSync(path.join(sb.base, 'data'));
  Object.assign(mementoConfig, { attachmentInboxDir: sb.inbox, attachmentStoreDir: undefined });
  db = await openFileDb(path.join(sb.base, 'data', 'memory.db'));
});
afterEach(async () => {
  await handle?.stop();
  handle = null;
  Object.assign(mementoConfig, saved);
  if (db.open) db.close();
  sb.cleanup();
});

describe.skipIf(process.platform === 'win32')('startAttachmentStore', () => {
  it('보관을 켠 적이 없으면 정리가 돌아도 폴더를 만들지 않는다', async () => {
    handle = await startAttachmentStore(db, 5);
    await new Promise((r) => setTimeout(r, 50));
    expect(existsSync(path.join(sb.base, 'data', 'attachments'))).toBe(false);
  });

  it('켠 적이 없는 채 뜬 서버도, 그 뒤 다른 프로세스가 저장한 복사본을 기억이 지워지면 지운다', async () => {
    handle = await startAttachmentStore(db, 20);
    await new Promise((r) => setTimeout(r, 50));
    const other = await openFileDb(db.name);
    const { memoryId, file } = await saveCopy(other, '1');
    other.close();
    forget(db, memoryId);
    await waitFor(() => !existsSync(file));
  });

  it('꺼진 설치도 행이 남았으면 기동 때와 주기마다 지우고, 멈춘 뒤에는 지우지 않는다', async () => {
    const [first, second, third] = [await saveCopy(db, '1'), await saveCopy(db, '2'), await saveCopy(db, '3')];
    forget(db, first.memoryId);
    handle = await startAttachmentStore(db, 20);
    await waitFor(() => !existsSync(first.file));
    forget(db, second.memoryId);
    await waitFor(() => !existsSync(second.file));
    await handle!.stop();
    forget(db, third.memoryId);
    await new Promise((r) => setTimeout(r, 80));
    expect(existsSync(third.file)).toBe(true);
  });

  it.each([['끈 설치', 0], ['켠 설치', 1024 * 1024]])('%s의 보관 폴더가 받는 폴더와 겹치면 기동 정리를 거쳐도 받는 폴더의 권한과 파일이 그대로다', async (_label, max) => {
    const { memoryId } = await saveCopy(db, '1');
    forget(db, memoryId);
    const sub = path.join(sb.inbox, 'ab');
    mkdirSync(sub);
    writeFileSync(path.join(sub, `${'ab'.repeat(32)}.png`), 'original');
    writeFileSync(path.join(sb.inbox, '.memento-store'), path.relative(sb.inbox, db.name));
    for (const dir of [sb.inbox, sub]) chmodSync(dir, 0o755);
    const before = fingerprint(sb.inbox);
    for (const storeDir of [sb.inbox, sub]) {
      Object.assign(mementoConfig, { attachmentsEnabled: max > 0, attachmentStoreMaxBytes: max, attachmentStoreDir: storeDir });
      const running = await startAttachmentStore(db);
      expect(running).not.toBeNull();
      await new Promise((r) => setTimeout(r, 50));
      await running!.stop();
      expect([sb.inbox, sub].map(modeOf)).toEqual([0o755, 0o755]);
    }
    expect(fingerprint(sb.inbox)).toEqual(before);
  });

  it('정리 사이에 DB 가 닫혀도 던지지 않는다', async () => {
    const { memoryId } = await saveCopy(db, '1');
    forget(db, memoryId);
    handle = await startAttachmentStore(db, 5);
    db.close();
    await expect(handle!.stop()).resolves.toBeUndefined();
  });
});
