import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mementoConfig } from '../../../../shared/config/index.js';
import { logger } from '../../../../shared/utils/logger.js';
import { createTestMemory } from '../../../../test/helpers/test-database.js';
import { hardDeleteMemoryItem, softDeleteMemoryItem, undeleteMemoryItem } from '../../../forgetting/index.js';
import { ForgettingPolicyService } from '../../../forgetting/services/forgetting-policy-service.js';
import { IntrospectionHealingService } from '../../introspection/introspection-healing-service.js';
import { purgeFile, runAttachmentPurge } from '../attachment-store-purge.js';
import { markValueFor, readStoreMark } from '../attachment-store.js';
import { dirOf, filesUnder, fingerprint, forget, place, rows, saveCopy, stage } from './store-test-kit.js';
import { createSandbox, put, type Sandbox } from './test-attachment-fs.js';
import { openFileDb } from './transcription-test-kit.js';

/** 복사본 정리 (#1937 spec 10.6, 16절 단계 3) */
const saved = { ...mementoConfig };
let sb: Sandbox;
let db: Database.Database;
let warn: ReturnType<typeof vi.spyOn>;
/** 받는 폴더의 원본. 어느 시험이든 끝에 처음과 같아야 한다 */
let originals: ReturnType<typeof fingerprint>;

beforeEach(async () => {
  sb = createSandbox();
  mkdirSync(path.join(sb.base, 'data'));
  Object.assign(mementoConfig, { attachmentsEnabled: true, attachmentInboxDir: sb.inbox, attachmentStoreMaxBytes: 1024 * 1024, attachmentStoreDir: undefined });
  db = await openFileDb(path.join(sb.base, 'data', 'memory.db'));
  put(path.join(sb.inbox, 'a.png'), 'photo');
  put(path.join(sb.inbox, 'sub', 'b.png'), 'other');
  originals = fingerprint(sb.inbox);
  warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  expect(fingerprint(sb.inbox)).toEqual(originals);
  vi.restoreAllMocks();
  Object.assign(mementoConfig, saved);
  if (db.open) db.close();
  sb.cleanup();
});

const event = { reason: 'test', policy: 'test' };
const save = (name: 'a.png' | 'sub/b.png' = 'a.png', opts: Parameters<typeof saveCopy>[2] = {}) => saveCopy(db, readFileSync(path.join(sb.inbox, name)), opts);
const mark = (dir: string) => path.join(dir, '.memento-store');
const warned = () => warn.mock.calls.map(([message, meta]: any[]) => `${meta?.code}: ${message}`);

describe.skipIf(process.platform === 'win32')('복사본 정리', () => {
  it('두 기억이 같은 파일을 쓰면 마지막 기억이 지워질 때 파일과 행을 지운다', async () => {
    const one = await save();
    const two = await save();
    const other = await save('sub/b.png');
    softDeleteMemoryItem(db, one.memoryId, event);
    expect(await runAttachmentPurge(db)).toBe('clean');
    expect(existsSync(one.file)).toBe(true);
    expect(rows(db).map((r) => r.memory_id)).toEqual([two.memoryId, other.memoryId]);

    hardDeleteMemoryItem(db, two.memoryId, event, { includeLive: true });
    expect(await runAttachmentPurge(db)).toBe('clean');
    expect(existsSync(one.file)).toBe(false);
    expect(existsSync(other.file)).toBe(true);
    expect(rows(db).map((r) => r.memory_id)).toEqual([other.memoryId]);
  });

  it('대체된 기억은 살아 있는 기억이라 복사본이 남는다', async () => {
    const { memoryId, file } = await save();
    db.prepare('UPDATE memory_item SET superseded_by = ? WHERE id = ?').run(createTestMemory(db, { content: '새 값' }), memoryId);
    await runAttachmentPurge(db);
    expect(existsSync(file)).toBe(true);
    expect(rows(db)).toHaveLength(1);
  });

  it('자동 망각은 복사본이 있는 기억도 똑같이 고르고, 복사본은 다음 정리에 없다', async () => {
    const episodic = await save('a.png', { type: 'episodic' });
    const working = await save('sub/b.png', { type: 'working' });
    db.prepare("UPDATE memory_item SET created_at = '2025-01-01T00:00:00.000Z', importance = 0.1").run();
    // 쓰임 기록을 모으기 시작한 때(통계의 가장 이른 행)부터 센다(#1751)
    db.prepare(`INSERT INTO meta_memory_stats (memory_id, created_at) SELECT id, '2025-01-01 00:00:00' FROM memory_item WHERE true
      ON CONFLICT(memory_id) DO UPDATE SET created_at = excluded.created_at`).run();
    const cleaned = await new ForgettingPolicyService({ softDeleteThreshold: 0.1 }).executeMemoryCleanup(db);
    expect(cleaned.softDeleted.sort()).toEqual([episodic.memoryId, working.memoryId].sort());
    await runAttachmentPurge(db);
    expect([episodic.file, working.file].map((f) => existsSync(f))).toEqual([false, false]);
    expect(rows(db)).toEqual([]);
  });

  it('자가 치유가 지운 기억의 복사본도 없다', async () => {
    const { memoryId, file } = await save();
    db.prepare('UPDATE memory_item SET importance = 0.1 WHERE id = ?').run(memoryId);
    db.prepare(`INSERT INTO meta_memory_stats (memory_id, recall_count, failure_count, avg_confidence) VALUES (?, 10, 9, 0.9)
      ON CONFLICT(memory_id) DO UPDATE SET recall_count = 10, failure_count = 9, avg_confidence = 0.9`).run(memoryId);
    vi.spyOn(IntrospectionHealingService.prototype as any, 'findMissingEmbeddingIds').mockReturnValue(new Set());
    const healed = await new IntrospectionHealingService(db, {} as never).heal({ dryRun: false });
    expect(healed.softDelete.memoryIds).toEqual([memoryId]);
    await runAttachmentPurge(db);
    expect(existsSync(file)).toBe(false);
  });

  it('정리 전에 되살리면 행과 파일이 그대로이고, 정리 뒤면 둘 다 없다', async () => {
    const { memoryId, file } = await save();
    softDeleteMemoryItem(db, memoryId, event);
    undeleteMemoryItem(db, memoryId, { actor: null });
    await runAttachmentPurge(db);
    expect([existsSync(file), rows(db).length]).toEqual([true, 1]);
    softDeleteMemoryItem(db, memoryId, event);
    await runAttachmentPurge(db);
    undeleteMemoryItem(db, memoryId, { actor: null });
    expect([existsSync(file), rows(db).length]).toEqual([false, 0]);
  });

  it('보관을 껐어도 행이 남았으면 지운다', async () => {
    const { memoryId, file } = await save();
    Object.assign(mementoConfig, { attachmentsEnabled: false, attachmentStoreMaxBytes: 0 });
    forget(db, memoryId);
    expect(await runAttachmentPurge(db)).toBe('clean');
    expect(existsSync(file)).toBe(false);
  });

  it('보관을 켠 적이 없으면 폴더를 만들지도, 같은 이름의 사용자 폴더를 건드리지도 않는다', async () => {
    Object.assign(mementoConfig, { attachmentStoreMaxBytes: 0 });
    expect(await runAttachmentPurge(db)).toBe('inactive');
    const own = path.join(sb.base, 'data', 'attachments');
    expect(existsSync(own)).toBe(false);
    mkdirSync(path.join(own, 'tmp'), { recursive: true, mode: 0o755 });
    put(path.join(own, 'tmp', '00000000-0000-0000-0000-000000000000.part'), 'mine');
    utimesSync(path.join(own, 'tmp', '00000000-0000-0000-0000-000000000000.part'), 1, 1);
    const before = fingerprint(own);
    expect(await runAttachmentPurge(db)).toBe('inactive');
    expect(fingerprint(own)).toEqual(before);
  });

  it('켰어도 아직 저장한 적이 없으면 폴더와 표지를 만들지 않는다', async () => {
    expect(await runAttachmentPurge(db)).toBe('clean');
    expect(readdirSync(path.join(sb.base, 'data')).filter((n) => !n.startsWith('memory.db'))).toEqual([]);
  });

  it('보관 폴더가 남이 쓸 수 있는 폴더면 행이 없어도 알린다', async () => {
    const own = path.join(sb.base, 'data', 'attachments');
    mkdirSync(own);
    chmodSync(own, 0o775);
    expect(await runAttachmentPurge(db)).toBe('unsafe_dir');
    expect(warned()[0]).toContain('0700');
  });

  describe('경쟁', () => {
    it('정리가 먼저여도 쥐고 있던 임시 파일이 제자리에 놓인다', async () => {
      const { memoryId, file } = await save();
      forget(db, memoryId);
      const staged = await stage(path.join(sb.base, 'data', 'attachments'), 'photo');
      await runAttachmentPurge(db);
      expect(existsSync(file)).toBe(false);
      db.transaction(() => place(db, staged, createTestMemory(db, { content: '새 기억' }))).immediate();
      await runAttachmentPurge(db);
      expect([existsSync(file), rows(db).length]).toEqual([true, 1]);
    });

    it('보관이 먼저면 정리는 산 행을 보고 파일을 둔다', async () => {
      const { memoryId, file } = await save();
      forget(db, memoryId);
      await save();
      await runAttachmentPurge(db);
      expect([existsSync(file), rows(db).length]).toEqual([true, 1]);
    });

    it('같은 연결의 트랜잭션이나 다른 연결의 쓰기 잠금이 열려 있으면 미루고, 다음에 지운다', async () => {
      const { memoryId, file } = await save();
      forget(db, memoryId);
      db.exec('BEGIN');
      expect(await runAttachmentPurge(db)).toBe('deferred');
      db.exec('ROLLBACK');
      const other = await openFileDb(db.name);
      other.exec('BEGIN IMMEDIATE');
      expect(await runAttachmentPurge(db)).toBe('deferred');
      expect(existsSync(file)).toBe(true);
      other.exec('ROLLBACK');
      other.close();
      expect(await runAttachmentPurge(db)).toBe('clean');
      expect(existsSync(file)).toBe(false);
    });

    it('파일을 지운 뒤 행을 지우기 전에 끊겨도 다음 정리가 행을 지운다', async () => {
      const { memoryId, file } = await save();
      forget(db, memoryId);
      rmSync(file);
      expect(await runAttachmentPurge(db)).toBe('clean');
      expect(rows(db)).toEqual([]);
    });
  });

  describe('지우지 못하는 파일', () => {
    it('sha 폴더가 받는 폴더로 가는 링크면 행을 남기고 알린다', async () => {
      const { memoryId, file, sha256 } = await save();
      forget(db, memoryId);
      const lure = path.join(sb.outside, 'lure');
      put(path.join(lure, `${sha256}.png`), 'user file');
      chmodSync(lure, 0o700);
      rmSync(path.dirname(file), { recursive: true });
      symlinkSync(lure, path.dirname(file));
      expect(await runAttachmentPurge(db)).toBe('undeletable');
      expect(readFileSync(path.join(lure, `${sha256}.png`), 'utf8')).toBe('user file');
      expect(rows(db)).toHaveLength(1);
      expect(warned().join()).toContain('attachment_store_undeletable');
    });

    it('이 판이 모르는 종류의 행은 파일 이름을 몰라 남긴다. sha256 모양이 아닌 행은 행만 지운다', async () => {
      const { memoryId } = await save();
      forget(db, memoryId);
      db.prepare("UPDATE memory_attachment SET media_type = 'video/mp4'").run();
      expect(await runAttachmentPurge(db)).toBe('undeletable');
      expect(rows(db)).toHaveLength(1);
      db.prepare("UPDATE memory_attachment SET sha256 = '../../inbox/a', media_type = 'image/png'").run();
      expect(await runAttachmentPurge(db)).toBe('clean');
      expect(rows(db)).toEqual([]);
    });
  });

  describe('받는 폴더와 겹침', () => {
    it.each([
      ['보관 폴더가 받는 폴더와 같음', () => sb.inbox],
      ['보관 폴더가 받는 폴더 안', () => path.join(sb.inbox, 'sub')],
      ['보관 폴더가 받는 폴더를 품음', () => sb.base],
      ['보관 폴더가 서버 임시 폴더 안', () => path.join(sb.base, 'data', 'tmp', 'attachments')],
    ])('%s: 아무것도 지우지 않고 알린다', async (_label, dir) => {
      const { memoryId, file, root } = await save();
      forget(db, memoryId);
      mementoConfig.attachmentStoreDir = dir();
      expect(await runAttachmentPurge(db)).toBe('overlap');
      expect(existsSync(file)).toBe(true);
      expect(rows(db)).toHaveLength(1);
      expect(warned()[0]).toContain('attachment_store_overlap');
      mementoConfig.attachmentStoreDir = root;
      expect(await runAttachmentPurge(db)).toBe('clean');
    });

    it('보관 폴더가 받는 폴더로 가는 링크여도 원본을 지우지 않는다', async () => {
      const { memoryId, sha256, root, dir } = await save();
      forget(db, memoryId);
      // 원본을 복사본과 같은 이름으로 둔 최악의 모양
      const lure = path.join(sb.inbox, path.basename(dir));
      const twin = put(path.join(lure, sha256.slice(0, 2), `${sha256}.png`), 'photo');
      writeFileSync(mark(lure), path.relative(lure, db.name));
      renameSync(root, path.join(sb.outside, 'moved'));
      symlinkSync(sb.inbox, root);
      originals = fingerprint(sb.inbox);
      expect(await runAttachmentPurge(db)).toBe('overlap');
      expect(existsSync(twin)).toBe(true);
    });

    it('정적 경로가 보관 폴더를 품어도 지우지 않는다', async () => {
      const { memoryId, file } = await save();
      forget(db, memoryId);
      vi.stubEnv('MEMENTO_STATIC_ROOT', path.join(sb.base, 'data'));
      expect(await runAttachmentPurge(db)).toBe('overlap');
      vi.unstubAllEnvs();
      expect(existsSync(file)).toBe(true);
    });
  });

  describe('폴더의 주인', () => {
    it('보관 폴더가 비었거나(마운트 안 됨) 없으면 행도 지우지 않고, 되돌리면 이어서 지운다', async () => {
      const { memoryId, file, root } = await save();
      forget(db, memoryId);
      const away = path.join(sb.outside, 'disk');
      renameSync(root, away);
      expect(await runAttachmentPurge(db)).toBe('mark');
      mkdirSync(root, { mode: 0o700 });
      expect(await runAttachmentPurge(db)).toBe('mark');
      expect(rows(db)).toHaveLength(1);
      expect(filesUnder(root)).toEqual([]);
      rmSync(root, { recursive: true });
      renameSync(away, root);
      expect(await runAttachmentPurge(db)).toBe('clean');
      expect([existsSync(file), rows(db).length]).toEqual([false, 0]);
    });

    it('경고는 하루 한 번이고 표지에 적을 값과 지우지 못한 수가 든다', async () => {
      const { memoryId, dir } = await save();
      forget(db, memoryId);
      rmSync(mark(dir));
      const now = Date.now();
      await runAttachmentPurge(db, { now });
      await runAttachmentPurge(db, { now: now + 10 * 60_000 });
      expect(warned()).toHaveLength(1);
      expect(warned()[0]).toContain(`${path.basename(dir)}/.memento-store)에 다음 값을 적으십시오: ../../memory.db `);
      expect(warned()[0]).toContain('1개');
      await runAttachmentPurge(db, { now: now + 25 * 60 * 60_000 });
      expect(warned()).toHaveLength(2);
    });

    it.each([
      ['따로 만든 DB', () => undefined],
      ['파일째 복사한 DB', (from: string, to: string) => copyFileSync(from, to)],
    ])('같은 폴더의 %s 와 같은 파일을 저장하면 어느 쪽이 먼저 지우고 정리해도 다른 쪽의 산 복사본이 남는다', async (_label, make) => {
      await save('sub/b.png');
      db.pragma('wal_checkpoint(TRUNCATE)');
      const second = path.join(sb.base, 'data', 'second.db');
      make(db.name, second);
      const other = await openFileDb(second);
      for (const [mine, theirs] of [[db, other], [other, db]] as const) {
        const alive = await saveCopy(theirs, 'photo');
        const gone = await saveCopy(mine, 'photo');
        forget(mine, gone.memoryId);
        await runAttachmentPurge(mine);
        expect(existsSync(alive.file)).toBe(true);
        forget(theirs, alive.memoryId);
        await runAttachmentPurge(theirs);
        expect(existsSync(alive.file)).toBe(false);
      }
      other.close();
    });

    it('파일째 복사한 DB 에서 물려받은 기억을 지우고 정리해도 원래 DB 의 복사본이 남는다. 원래 DB 가 지우면 사본의 물려받은 행만 남는다', async () => {
      const { memoryId, file, dir } = await save();
      db.pragma('wal_checkpoint(TRUNCATE)');
      copyFileSync(db.name, path.join(sb.base, 'data', 'copy.db'));
      const copy = await openFileDb(path.join(sb.base, 'data', 'copy.db'));
      // 사본이 같은 기억에 같은 파일을 다시 저장하면 제 하위 폴더에 따로 둔다
      const own = await saveCopy(copy, 'photo', { memoryId });
      expect(own.dir).not.toBe(dir);
      expect(rows(copy).map((r) => r.store_folder)).toEqual([dir, own.dir].map((d) => path.basename(d)));
      forget(db, memoryId);
      expect(await runAttachmentPurge(db)).toBe('clean');
      expect([existsSync(file), existsSync(own.file)]).toEqual([false, true]);
      await save();
      forget(copy, memoryId);
      expect(await runAttachmentPurge(copy)).toBe('mark');
      expect([existsSync(file), existsSync(own.file)]).toEqual([true, false]);
      expect(rows(copy).map((r) => r.store_folder)).toEqual([path.basename(dir)]);
      copy.close();
    });

    it('컨테이너 둘처럼 경로가 같은 다른 DB 가 보관 폴더 하나를 함께 써도 서로의 복사본을 지우지 않는다', async () => {
      const shared = path.join(sb.base, 'shared');
      mementoConfig.attachmentStoreDir = shared;
      const theirs = await save();
      const name = db.name;
      db.close();
      renameSync(path.dirname(name), path.join(sb.base, 'other-container'));
      mkdirSync(path.dirname(name));
      db = await openFileDb(name);
      const mine = await save();
      expect(readFileSync(mark(mine.dir), 'utf8')).toBe(readFileSync(mark(theirs.dir), 'utf8'));
      forget(db, mine.memoryId);
      expect(await runAttachmentPurge(db)).toBe('clean');
      expect([existsSync(mine.file), existsSync(theirs.file)]).toEqual([false, true]);
    });

    it('DB 이름을 바꾸면 옛 복사본의 지우기만 멈추고, 새 저장은 새 하위 폴더에서 지워진다', async () => {
      const { memoryId, file } = await save();
      db.pragma('wal_checkpoint(TRUNCATE)');
      const name = db.name;
      db.close();
      renameSync(name, path.join(sb.base, 'data', 'renamed.db'));
      db = await openFileDb(path.join(sb.base, 'data', 'renamed.db'));
      const next = await save();
      for (const id of [memoryId, next.memoryId]) forget(db, id);
      expect(await runAttachmentPurge(db)).toBe('mark');
      expect([existsSync(file), existsSync(next.file)]).toEqual([true, false]);
      expect(rows(db).map((r) => r.memory_id)).toEqual([memoryId]);
    });

    it('하위 폴더가 받는 폴더로 가는 링크이거나 행의 하위 폴더 이름이 이상하면 지우지 않고 알린다', async () => {
      const { memoryId, sha256, dir } = await save();
      forget(db, memoryId);
      const twin = put(path.join(sb.inbox, sha256.slice(0, 2), `${sha256}.png`), 'photo');
      writeFileSync(mark(sb.inbox), '../../memory.db');
      renameSync(dir, path.join(sb.outside, 'moved'));
      symlinkSync(sb.inbox, dir);
      originals = fingerprint(sb.inbox);
      expect(await runAttachmentPurge(db)).toBe('unsafe_dir');
      db.prepare("UPDATE memory_attachment SET store_folder = '../../inbox'").run();
      expect(await runAttachmentPurge(db)).toBe('mark');
      expect([existsSync(twin), rows(db).length]).toEqual([true, 1]);
    });

    it.each(['copies', 'A'.repeat(32), `${'0'.repeat(31)}g`, path.join('sub', '0'.repeat(32))])('이 모듈이 짓지 않은 이름(%s)의 폴더는 표지, 권한, 파일이 모두 맞아도 지우지 않고 알린다', async (folder) => {
      const { memoryId, sha256, dir, root } = await save();
      forget(db, memoryId);
      // 이름 말고는 제 폴더와 같게 둔다: 0700, 이 DB 를 가리키는 표지, 행이 가리키는 파일
      const odd = path.join(root, folder);
      mkdirSync(path.dirname(odd), { recursive: true, mode: 0o700 });
      renameSync(dir, odd);
      writeFileSync(mark(odd), markValueFor(odd, db.name));
      expect(readStoreMark(odd, db.name)).toBe('match');
      db.prepare('UPDATE memory_attachment SET store_folder = ?').run(folder);
      const file = path.join(odd, sha256.slice(0, 2), `${sha256}.png`);
      const next = await save('sub/b.png');
      forget(db, next.memoryId);
      expect(await runAttachmentPurge(db)).toBe('mark');
      expect([existsSync(file), rows(db).map((r) => r.memory_id)]).toEqual([true, [memoryId]]);
      // 이름이 이상한 폴더는 알리고, 제 폴더의 정리는 이어 간다
      expect(warned().join()).toContain('행의 폴더 이름을 확인하십시오');
      expect(existsSync(next.file)).toBe(false);
    });

    it('정리가 고른 뒤 트랜잭션 안에서 다시 볼 때도 이름을 본다', async () => {
      const { memoryId, sha256, dir, root } = await save();
      forget(db, memoryId);
      const odd = path.join(root, 'copies');
      renameSync(dir, odd);
      writeFileSync(mark(odd), markValueFor(odd, db.name));
      db.prepare('UPDATE memory_attachment SET store_folder = ?').run('copies');
      expect(purgeFile(db, root, 'copies', sha256)).toBe('mark');
      expect([existsSync(path.join(odd, sha256.slice(0, 2), `${sha256}.png`)), rows(db).length]).toEqual([true, 1]);
    });

    it('DB 폴더를 통째로 옮기면 그대로 돈다', async () => {
      const { memoryId, dir } = await save();
      const folder = path.basename(dir);
      forget(db, memoryId);
      db.close();
      renameSync(path.join(sb.base, 'data'), path.join(sb.base, 'moved'));
      db = await openFileDb(path.join(sb.base, 'moved', 'memory.db'));
      expect(await runAttachmentPurge(db)).toBe('clean');
      expect(filesUnder(path.join(sb.base, 'moved', 'attachments'))).toEqual([path.join(folder, '.memento-store')]);
    });

    it('보관 폴더만 옮기면 옛 복사본의 지우기만 멈추고, 경고가 알려 준 값을 적으면 이어서 지운다', async () => {
      const { memoryId, root, dir } = await save();
      forget(db, memoryId);
      const moved = path.join(sb.outside, 'deep', 'copies');
      mkdirSync(path.dirname(moved));
      renameSync(root, moved);
      mementoConfig.attachmentStoreDir = moved;
      const after = await save('sub/b.png');
      forget(db, after.memoryId);
      expect(await runAttachmentPurge(db)).toBe('mark');
      expect(existsSync(after.file)).toBe(false);
      expect(rows(db).map((r) => r.memory_id)).toEqual([memoryId]);
      const old = path.join(moved, path.basename(dir));
      expect(filesUnder(old)).toHaveLength(2);
      const value = /적으십시오: (\S+)/.exec(warned()[0]!)![1]!;
      writeFileSync(mark(old), `${value}\n`);
      expect(await runAttachmentPurge(db)).toBe('clean');
      expect(filesUnder(old)).toEqual(['.memento-store']);
    });

    it('보관 폴더를 옆 폴더로 바꿨다가 되돌려도, 바꾼 동안 저장한 복사본의 행을 파일 없이 지우지 않는다', async () => {
      await save();
      mementoConfig.attachmentStoreDir = path.join(sb.base, 'data', 'copies');
      const [gone, kept] = [await save('sub/b.png'), await saveCopy(db, 'kept')];
      forget(db, gone.memoryId);
      await runAttachmentPurge(db);
      expect([existsSync(gone.file), existsSync(kept.file)]).toEqual([false, true]);
      mementoConfig.attachmentStoreDir = undefined;
      forget(db, kept.memoryId);
      expect(await runAttachmentPurge(db)).toBe('mark');
      expect([existsSync(kept.file), rows(db).some((r) => r.memory_id === kept.memoryId)]).toEqual([true, true]);
    });

    it('첫 저장 전 백업으로 DB 를 되돌려도 다음 저장과 정리가 된다', async () => {
      db.pragma('wal_checkpoint(TRUNCATE)');
      const backup = path.join(sb.outside, 'before.db');
      copyFileSync(db.name, backup);
      const lost = await save('sub/b.png');
      const file = db.name;
      db.close();
      for (const suffix of ['-wal', '-shm']) rmSync(`${file}${suffix}`, { force: true });
      copyFileSync(backup, file);
      db = await openFileDb(file);
      const next = await save();
      forget(db, next.memoryId);
      expect(await runAttachmentPurge(db)).toBe('clean');
      expect(existsSync(next.file)).toBe(false);
      expect(existsSync(lost.file)).toBe(true);
      await runAttachmentPurge(db, { reportRowless: true });
      expect(warned()).toEqual([expect.stringMatching(new RegExp(`attachment_store_rowless.*${path.basename(lost.dir)} .*1개`))]);
    });
  });

  it('tmp 는 DB 들이 함께 쓴다. 서버가 지은 이름의 1시간 지난 파일만, 표지와 어느 DB 의 것인지와 상관없이 지운다', async () => {
    const { root, dir } = await save();
    rmSync(mark(dir));
    const old = (await stage(root, 'old')).stagePath;
    const fresh = (await stage(root, 'fresh')).stagePath;
    const foreign = put(path.join(root, 'tmp', 'notes.txt'), 'x');
    for (const file of [old, foreign]) utimesSync(file, new Date(Date.now() - 61 * 60_000), new Date(Date.now() - 61 * 60_000));
    const other = await openFileDb(path.join(sb.base, 'data', 'second.db'));
    await runAttachmentPurge(other);
    other.close();
    expect([old, fresh, foreign].map((f) => existsSync(f))).toEqual([false, true, true]);
  });
});
