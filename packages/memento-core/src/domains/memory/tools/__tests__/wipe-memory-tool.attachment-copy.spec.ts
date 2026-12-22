/** wipe_memory 가 지운 기억의 첨부 복사본 (#1937 spec 10.3, 10.6). 보관을 끈 설치(시험 기본값)에서도 돈다. */
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mementoConfig } from '../../../../shared/config/index.js';
import { logger } from '../../../../shared/utils/logger.js';
import { createTestMemory } from '../../../../test/helpers/test-database.js';
import type { ToolContext } from '../../../../tools/types.js';
import { fingerprint, rows, saveCopy } from '../../attachment/__tests__/store-test-kit.js';
import { createSandbox, put, type Sandbox } from '../../attachment/__tests__/test-attachment-fs.js';
import { openFileDb } from '../../attachment/__tests__/transcription-test-kit.js';
import { WipeMemoryTool } from '../wipe-memory-tool.js';

const saved = { ...mementoConfig };
let sb: Sandbox;
let db: Database.Database;

beforeEach(async () => {
  sb = createSandbox();
  mkdirSync(path.join(sb.base, 'data'));
  Object.assign(mementoConfig, { attachmentInboxDir: sb.inbox, attachmentStoreDir: undefined });
  db = await openFileDb(path.join(sb.base, 'data', 'memory.db'));
  vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  Object.assign(mementoConfig, saved);
  if (db.open) db.close();
  sb.cleanup();
});

async function wipe(id: string) {
  const result = await new WipeMemoryTool().handle({ id, dry_run: false, zero_fill: true }, { db, services: {} as any, agentId: 'admin' } as ToolContext);
  return JSON.parse(result.content[0].text);
}

describe.skipIf(process.platform === 'win32')('wipe_memory removes attachment copies', () => {
  it('지운 기억의 복사본, 행, sha256 바이트가 없고 받는 폴더의 원본은 그대로다', async () => {
    const original = put(path.join(sb.inbox, 'a.png'), 'photo');
    const before = fingerprint(sb.inbox);
    const target = await saveCopy(db, readFileSync(original));
    const keep = await saveCopy(db, 'other');

    const payload = await wipe(target.memoryId);
    expect(payload.message).toBe('Successfully wiped 1 memories');
    expect(payload).not.toHaveProperty('attachment_copies_left');
    expect([target.file, keep.file].map((f) => existsSync(f))).toEqual([false, true]);
    expect(rows(db).map((r) => r.memory_id)).toEqual([keep.memoryId]);
    expect(fingerprint(sb.inbox)).toEqual(before);
    for (const file of [db.name, `${db.name}-wal`]) {
      if (existsSync(file)) expect(readFileSync(file).includes(target.sha256.slice(0, 16)), file).toBe(false);
    }
  });

  it('다른 기억이 같은 파일을 쓰면 파일은 남기고 지운 기억의 행만 지운다', async () => {
    const one = await saveCopy(db, 'photo');
    const two = await saveCopy(db, 'photo');
    expect(await wipe(one.memoryId)).not.toHaveProperty('attachment_copies_left');
    expect(existsSync(two.file)).toBe(true);
    expect(rows(db).map((r) => r.memory_id)).toEqual([two.memoryId]);
  });

  it('표지가 없으면 기억은 지우고 복사본을 지우지 못했다고 답한다', async () => {
    const { memoryId, file, root } = await saveCopy(db, 'photo');
    rmSync(path.join(root, '.memento-store'));
    const payload = await wipe(memoryId);
    expect(payload).toMatchObject({ success: true, purged_count: 1, attachment_copies_left: 1 });
    expect(payload.message).toContain('첨부 복사본 1개는 아직 지우지 못했습니다');
    expect(existsSync(file)).toBe(true);
    expect(JSON.stringify(payload)).not.toContain(sb.base);
  });

  it('복사본이 없는 기억이면 응답이 그대로이고 폴더를 만들지 않는다', async () => {
    const payload = await wipe(createTestMemory(db, { content: '글만 있는 기억' }));
    expect(payload.message).toBe('Successfully wiped 1 memories');
    expect(payload).not.toHaveProperty('attachment_copies_left');
    expect(existsSync(path.join(sb.base, 'data', 'attachments'))).toBe(false);
  });
});
