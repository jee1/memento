import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestMemory } from '../../../../test/helpers/test-database.js';
import { openStoreStage, openStoredCopy, placeStagedCopy, readStoreMark, resolveStoreRoot, storedPathFor, undoStagedCopy } from '../attachment-store.js';
import { runAttachmentPurge } from '../attachment-store-purge.js';
import { dirOf, filesUnder, fingerprint, forget, modeOf, place, PNG, rows, saveCopy, shaOf, stage } from './store-test-kit.js';
import { createSandbox, put, type Sandbox } from './test-attachment-fs.js';
import { openFileDb } from './transcription-test-kit.js';

/** 복사본 보관 폴더 (#1937 spec 10.3, 10.5) */
let sb: Sandbox;
let db: Database.Database;
let root: string;
let previousUmask: number;

beforeEach(async () => {
  sb = createSandbox();
  mkdirSync(path.join(sb.base, 'data'));
  db = await openFileDb(path.join(sb.base, 'data', 'memory.db'));
  root = resolveStoreRoot(db.name)!;
  previousUmask = process.umask(0o000);
});
afterEach(() => {
  process.umask(previousUmask);
  if (db.open) db.close();
  sb.cleanup();
});

const dir = () => dirOf(db, root);
const mark = () => path.join(dir(), '.memento-store');
/** 보관 폴더에서 본, 이 DB 하위 폴더 안의 이름 */
const own = (...names: string[]) => names.map((n) => path.join(path.basename(dir()), n));
const undo = (staged: Parameters<typeof undoStagedCopy>[1]) => db.transaction(() => undoStagedCopy(db, staged)).immediate();

describe.skipIf(process.platform === 'win32')('복사본 보관 폴더', () => {
  it('자리는 실제 DB 파일 옆 attachments 이고, DB 폴더가 없는 지정이면 없다', () => {
    expect(root).toBe(path.join(sb.base, 'data', 'attachments'));
    symlinkSync(db.name, path.join(sb.base, 'alias.db'));
    expect(resolveStoreRoot(path.join(sb.base, 'alias.db'))).toBe(root);
    expect(resolveStoreRoot(db.name, '/elsewhere/copies')).toBe('/elsewhere/copies');
    expect([resolveStoreRoot(':memory:', '/x'), resolveStoreRoot('', '/x'), resolveStoreRoot('file:x.db', '/x')]).toEqual([null, null, null]);
  });

  it('umask 와 상관없이 폴더는 0700, 파일과 표지는 0600 이고 이름은 sha256 이다', async () => {
    const { file, sha256 } = await saveCopy(db, 'photo');
    expect(path.basename(dir())).toMatch(/^[0-9a-f]{32}$/);
    expect(file).toBe(path.join(dir(), sha256.slice(0, 2), `${sha256}.png`));
    expect(sha256).toBe(shaOf('photo'));
    expect(readFileSync(file, 'utf8')).toBe('photo');
    expect([root, path.join(root, 'tmp'), dir(), path.dirname(file)].map(modeOf)).toEqual([0o700, 0o700, 0o700, 0o700]);
    expect([file, mark()].map(modeOf)).toEqual([0o600, 0o600]);
    expect(filesUnder(root)).toEqual([...own('.memento-store'), path.relative(root, file)].sort());
    expect(rows(db)).toMatchObject([{ role: 'full', sha256, source_sha256: sha256, media_type: PNG, size_bytes: 5 }]);
  });

  it('원본을 옮기고, 고치고, 지운 뒤에도 복사본의 sha256 이 같다', async () => {
    const original = put(path.join(sb.inbox, 'a.png'), 'original bytes');
    const { file, sha256 } = await saveCopy(db, readFileSync(original));
    renameSync(original, path.join(sb.inbox, 'b.png'));
    writeFileSync(path.join(sb.inbox, 'b.png'), 'edited');
    expect(shaOf(readFileSync(file))).toBe(sha256);
    rmSync(path.join(sb.inbox, 'b.png'));
    expect(shaOf(readFileSync(file))).toBe(sha256);
  });

  it('같은 바이트를 두 기억이 쓰면 파일은 하나다. 종류가 다르게 판별돼도 첫 행의 이름을 따른다', async () => {
    const first = await saveCopy(db, 'same');
    await saveCopy(db, 'same', { mediaType: 'image/webp' });
    expect(filesUnder(root)).toHaveLength(2);
    expect(rows(db).map((r) => r.media_type)).toEqual([PNG, PNG]);
    expect(existsSync(first.file)).toBe(true);
  });

  it('같은 기억에 같은 파일을 다시 넣으면 행도 하나다', async () => {
    const { memoryId } = await saveCopy(db, 'same');
    await saveCopy(db, 'same', { memoryId });
    expect(rows(db)).toHaveLength(1);
  });

  it('디스크에서 깨진 파일은 다시 저장할 때 고쳐진다', async () => {
    const { file, sha256 } = await saveCopy(db, 'good');
    writeFileSync(file, 'rotten');
    await saveCopy(db, 'good');
    expect(shaOf(readFileSync(file))).toBe(sha256);
  });

  it('모르는 종류는 거절하고 임시 파일을 남기지 않는다', async () => {
    await expect(saveCopy(db, 'x', { mediaType: 'text/html' })).rejects.toMatchObject({ code: 'attachment_conversion_failed' });
    expect(rows(db)).toEqual([]);
    expect(filesUnder(root)).toEqual([]);
  });

  it('트랜잭션 밖에서는 제자리에 놓지도 되돌리지도 않는다', async () => {
    const staged = await stage(root, 'x');
    expect(() => place(db, staged, 'm1')).toThrow(/transaction/);
    expect(() => undoStagedCopy(db, staged)).toThrow(/transaction/);
  });

  it('시간 상한에 걸리면 임시 파일을 지우고 timeout 이다', async () => {
    const abort = new AbortController();
    const out = await openStoreStage(root, abort.signal);
    await out.write(Buffer.from('half'));
    abort.abort();
    await expect(out.write(Buffer.from('rest'))).rejects.toMatchObject({ code: 'attachment_conversion_timeout' });
    expect(filesUnder(root)).toEqual([]);
  });

  describe('되돌림', () => {
    it('되돌려진 트랜잭션이 새로 놓은 파일은 지운다', async () => {
      const staged = await stage(root, 'new');
      expect(() => db.transaction(() => {
        place(db, staged, createTestMemory(db, { content: '되돌릴 기억' }));
        throw new Error('rollback');
      }).immediate()).toThrow('rollback');
      expect(existsSync(storedPathFor(dir(), staged.sha256, PNG)!)).toBe(true);
      undo(staged);
      expect(filesUnder(root)).toEqual(own('.memento-store'));
    });

    it('BUSY 로 처음부터 다시 돌아도 행이 들어가고, 끝내 실패하면 첫 시도가 만든 파일을 지운다', async () => {
      const staged = await stage(root, 'retry');
      const attempt = (fail: boolean) => () => db.transaction(() => {
        place(db, staged, createTestMemory(db, { content: `다시 ${Math.random()}` }));
        if (fail) throw new Error('SQLITE_BUSY');
      }).immediate();
      expect(attempt(true)).toThrow();
      expect(attempt(true)).toThrow();
      undo(staged);
      expect(filesUnder(root)).toEqual(own('.memento-store'));

      const again = await stage(root, 'retry');
      expect(() => db.transaction(() => { place(db, again, 'm1'); throw new Error('SQLITE_BUSY'); }).immediate()).toThrow();
      db.transaction(() => place(db, again, createTestMemory(db, { content: '둘째 시도' }))).immediate();
      undo(again);
      expect(rows(db)).toHaveLength(1);
      expect(existsSync(storedPathFor(dir(), again.sha256, PNG)!)).toBe(true);
    });

    it('전부터 있던 행 없는 파일은 덮었어도 남긴다', async () => {
      const { file } = await saveCopy(db, 'rowless');
      db.prepare('DELETE FROM memory_attachment').run();
      const staged = await stage(root, 'rowless');
      expect(() => db.transaction(() => { place(db, staged, 'm1'); throw new Error('no'); }).immediate()).toThrow();
      undo(staged);
      expect(existsSync(file)).toBe(true);
    });

    it.each([['없으면', null], ['다르면', 'other.db\n']])('표지가 %s 새로 놓은 파일도 남긴다', async (_label, value) => {
      const staged = await stage(root, 'kept');
      expect(() => db.transaction(() => { place(db, staged, 'm1'); throw new Error('no'); }).immediate()).toThrow();
      if (value === null) rmSync(mark());
      else writeFileSync(mark(), value);
      undo(staged);
      expect(existsSync(storedPathFor(dir(), staged.sha256, PNG)!)).toBe(true);
    });
  });

  describe('표지', () => {
    it('첫 저장이 하위 폴더에서 본 DB 의 상대 경로 한 줄을 적는다', async () => {
      await saveCopy(db, 'x');
      expect(readFileSync(mark(), 'utf8')).toBe('../../memory.db\n');
      expect(readStoreMark(dir(), db.name)).toBe('match');
    });

    it('표지는 첫 복사본보다 먼저 생기고, 그 사이에 서버가 죽어도 다음 저장과 정리가 된다', async () => {
      const staged = await stage(root, 'first');
      const shard = path.dirname(storedPathFor(dir(), staged.sha256, PNG)!);
      // 표지를 만든 다음 단계(두 글자 폴더 만들기)에서 멈춘다. 되돌리기도 부르지 않아 죽은 때와 같다
      mkdirSync(dir(), { mode: 0o700 });
      symlinkSync(sb.outside, shard);
      expect(() => db.transaction(() => place(db, staged, 'm1')).immediate()).toThrow();
      expect(readStoreMark(dir(), db.name)).toBe('match');
      expect([filesUnder(sb.outside), rows(db)]).toEqual([[], []]);
      rmSync(shard);

      const name = db.name;
      db.close();
      db = await openFileDb(name);
      const { memoryId, file } = await saveCopy(db, 'first');
      forget(db, memoryId);
      expect(await runAttachmentPurge(db)).toBe('clean');
      expect(existsSync(file)).toBe(false);
    });

    it('표지를 쓰다 죽어 임시 파일과 빈 두 글자 폴더만 남았으면 다음 저장이 표지를 만든다', async () => {
      await stage(root, 'left behind');
      mkdirSync(path.join(dir(), 'ab'), { recursive: true, mode: 0o700 });
      await saveCopy(db, 'x');
      expect(readStoreMark(dir(), db.name)).toBe('match');
    });

    it('첫 복사본을 놓고 커밋 전에 죽었어도 표지가 맞아 다음 저장과 정리가 된다', async () => {
      const staged = await stage(root, 'x');
      expect(() => db.transaction(() => { place(db, staged, 'm1'); throw new Error('killed'); }).immediate()).toThrow('killed');
      const { memoryId, file } = await saveCopy(db, 'x');
      forget(db, memoryId);
      expect(await runAttachmentPurge(db)).toBe('clean');
      expect(existsSync(file)).toBe(false);
    });

    it('행이 있는데 표지가 없으면 만들지 않고, 저장은 된다', async () => {
      await saveCopy(db, 'x');
      rmSync(mark());
      const second = await saveCopy(db, 'y');
      expect(existsSync(mark())).toBe(false);
      expect(existsSync(second.file)).toBe(true);
    });

    it('하위 폴더에 다른 값의 표지가 있으면 덮지 않고, 저장은 된다', async () => {
      mkdirSync(dir(), { recursive: true, mode: 0o700 });
      chmodSync(root, 0o700);
      writeFileSync(mark(), '../../other.db\n');
      expect(existsSync((await saveCopy(db, 'y')).file)).toBe(true);
      expect(readFileSync(mark(), 'utf8')).toBe('../../other.db\n');
      expect(readStoreMark(dir(), db.name)).toBe('mismatch');
    });

    it('줄 끝이 달라도 읽고, 링크이거나 폴더이거나 다른 값이면 어긋난 것이다', async () => {
      await saveCopy(db, 'x');
      writeFileSync(mark(), '../../memory.db');
      expect(readStoreMark(dir(), db.name)).toBe('match');
      writeFileSync(mark(), '../../memory.db\r\n');
      expect(readStoreMark(dir(), db.name)).toBe('match');
      renameSync(mark(), path.join(sb.outside, 'mark'));
      symlinkSync(path.join(sb.outside, 'mark'), mark());
      expect(readStoreMark(dir(), db.name)).toBe('mismatch');
      rmSync(mark());
      mkdirSync(mark());
      expect(readStoreMark(dir(), db.name)).toBe('mismatch');
    });
  });

  describe('링크와 남의 폴더', () => {
    it('보관 폴더가 받는 폴더로 가는 링크면 쓰지 않고 원본도 그대로다', async () => {
      put(path.join(sb.inbox, 'a.png'), 'original');
      const before = fingerprint(sb.inbox);
      symlinkSync(sb.inbox, root);
      await expect(stage(root, 'x')).rejects.toMatchObject({ code: 'attachment_conversion_failed' });
      expect(fingerprint(sb.inbox)).toEqual(before);
    });

    it('sha 폴더가 받는 폴더로 가는 링크면 놓지 않고 원본도 그대로다', async () => {
      const staged = await stage(root, 'photo');
      put(path.join(sb.inbox, `${staged.sha256}.png`), 'original');
      chmodSync(sb.inbox, 0o700);
      const before = fingerprint(sb.inbox);
      mkdirSync(dir(), { mode: 0o700 });
      symlinkSync(sb.inbox, path.join(dir(), staged.sha256.slice(0, 2)));
      expect(() => db.transaction(() => place(db, staged, 'm1')).immediate()).toThrow();
      expect(rows(db)).toEqual([]);
      expect(fingerprint(sb.inbox)).toEqual(before);
    });

    it('제자리에 원본으로 가는 링크나 하드 링크가 있으면 이름만 바뀌고 원본은 그대로다', async () => {
      const original = put(path.join(sb.inbox, 'a.png'), 'not the same bytes');
      for (const link of [symlinkSync, linkSync]) {
        const bytes = `photo ${link.name}`;
        const target = storedPathFor(dir(), shaOf(bytes), PNG)!;
        mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        for (const d of [root, dir()]) chmodSync(d, 0o700);
        link(original, target);
        const before = fingerprint(sb.inbox);
        await saveCopy(db, bytes);
        expect(readFileSync(target, 'utf8')).toBe(bytes);
        expect(fingerprint(sb.inbox)).toEqual(before);
      }
    });

    it('남이 쓸 수 있는 보관 폴더에는 쓰지 않는다', async () => {
      mkdirSync(root, { mode: 0o777 });
      await expect(stage(root, 'x')).rejects.toMatchObject({ code: 'attachment_conversion_failed' });
      expect(filesUnder(root)).toEqual([]);
    });
  });

  describe('열기', () => {
    it('행과 크기가 같은 일반 파일만 연다', async () => {
      const { file } = await saveCopy(db, 'readable');
      const row = rows(db)[0]!;
      const handle = await openStoredCopy(root, row);
      expect((await handle!.readFile()).toString()).toBe('readable');
      await handle!.close();

      expect(await openStoredCopy(root, { ...row, size_bytes: 3 })).toBeNull();
      expect(await openStoredCopy(root, { ...row, sha256: '../../memory.db' })).toBeNull();
      expect(await openStoredCopy(root, { ...row, media_type: 'text/html' })).toBeNull();
      expect(await openStoredCopy(root, { ...row, store_folder: `../attachments/${row.store_folder}` })).toBeNull();
      copyFileSync(file, path.join(sb.outside, 'same'));
      rmSync(file);
      expect(await openStoredCopy(root, row)).toBeNull();
      symlinkSync(path.join(sb.outside, 'same'), file);
      expect(await openStoredCopy(root, row)).toBeNull();
      expect(statSync(file).size).toBe(row.size_bytes);
    });
  });

  it('놓기에 넘긴 종류가 아니라 서버 표의 확장자를 쓴다', async () => {
    const staged = await stage(root, 'sound');
    db.transaction(() => placeStagedCopy(db, staged, { memory_id: 'm1', role: 'full', source_sha256: staged.sha256, media_type: 'audio/mpeg', created_at: 'now' })).immediate();
    expect(filesUnder(root)).toContain(own(staged.sha256.slice(0, 2))[0] + `/${staged.sha256}.mp3`);
  });
});
