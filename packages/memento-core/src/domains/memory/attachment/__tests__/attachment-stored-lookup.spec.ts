import { chmodSync, mkdirSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { downloadableRowsOf } from '../../repositories/memory-item-repository.js';
import { findStoredCopy, resolveStoreRoot } from '../attachment-store.js';
import { forget, modeOf, rows, saveCopy } from './store-test-kit.js';
import { createSandbox, type Sandbox } from './test-attachment-fs.js';
import { openFileDb } from './transcription-test-kit.js';

/** 행이 가리키는 복사본 가운데 실제로 있는 것을 고른다 (#1937 spec 10.7) */
let sb: Sandbox;
let db: Database.Database;
let root: string;

beforeEach(async () => {
  sb = createSandbox();
  mkdirSync(path.join(sb.base, 'data'));
  db = await openFileDb(path.join(sb.base, 'data', 'memory.db'));
  root = resolveStoreRoot(db.name)!;
});
afterEach(() => {
  if (db.open) db.close();
  sb.cleanup();
});

const OTHER = 'f'.repeat(32);

/** 하위 폴더 이름만 다른 둘째 행. 파일은 첫 행의 자리에 그대로 있다 */
function addSibling(overrides: Record<string, unknown> = {}) {
  const [first] = rows(db);
  const sibling = { ...first!, id: '11111111-1111-4111-8111-111111111111', store_folder: OTHER, ...overrides };
  db.prepare(
    `INSERT INTO memory_attachment (id, memory_id, role, source_sha256, sha256, store_folder, media_type, size_bytes, created_at)
     VALUES (@id, @memory_id, @role, @source_sha256, @sha256, @store_folder, @media_type, @size_bytes, @created_at)`,
  ).run(sibling);
  return sibling;
}

describe.skipIf(process.platform === 'win32')('복사본 찾기', () => {
  it('파일이 같은 크기로 있으면 그 행이고, 지워지거나 크기가 바뀌면 없다', async () => {
    const { file } = await saveCopy(db, 'photo');
    expect(await findStoredCopy(root, rows(db))).toEqual(rows(db)[0]);
    truncateSync(file, 2);
    expect(await findStoredCopy(root, rows(db))).toBeNull();
    rmSync(file);
    expect(await findStoredCopy(root, rows(db))).toBeNull();
    expect(await findStoredCopy(root, [])).toBeNull();
  });

  it('하위 폴더만 다른 행이 둘이면 파일이 있는 행이다. 순서와 상관없고, 양쪽에 없으면 없다', async () => {
    const { file } = await saveCopy(db, 'photo');
    addSibling();
    const [here, there] = rows(db);
    expect((await findStoredCopy(root, [here!, there!]))?.id).toBe(here!.id);
    expect((await findStoredCopy(root, [there!, here!]))?.id).toBe(here!.id);

    const moved = path.join(root, OTHER, here!.sha256.slice(0, 2));
    mkdirSync(moved, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(moved, path.basename(file)), 'photo');
    expect((await findStoredCopy(root, [there!, here!]))?.id).toBe(there!.id);
    truncateSync(path.join(moved, path.basename(file)), 1);
    expect((await findStoredCopy(root, [there!, here!]))?.id).toBe(here!.id);
    rmSync(file);
    expect(await findStoredCopy(root, [there!, here!])).toBeNull();
  });

  it.skipIf(process.getuid?.() === 0)('폴더를 읽지 못하면 없다고 답하지 않고 던진다. 다른 행의 파일이 있으면 그 행이다', async () => {
    const { dir, file } = await saveCopy(db, 'photo');
    const [here] = rows(db);
    const other = { ...here!, id: 'other', store_folder: 'e'.repeat(32) };
    const moved = path.join(root, other.store_folder, path.basename(path.dirname(file)));
    chmodSync(dir, 0o000);
    try {
      await expect(findStoredCopy(root, [here!])).rejects.toMatchObject({ code: 'EACCES' });
      await expect(findStoredCopy(root, [here!, other])).rejects.toMatchObject({ code: 'EACCES' });
      mkdirSync(moved, { recursive: true, mode: 0o700 });
      writeFileSync(path.join(moved, path.basename(file)), 'photo');
      expect((await findStoredCopy(root, [here!, other]))?.id).toBe('other');
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  it.skipIf(process.getuid?.() === 0)('파일의 읽기 권한이 없으면 던진다. 다른 행의 파일을 읽을 수 있으면 그 행이다', async () => {
    const { file } = await saveCopy(db, 'photo');
    const [here] = rows(db);
    const other = { ...here!, id: 'other', store_folder: OTHER };
    const moved = path.join(root, OTHER, path.basename(path.dirname(file)));
    chmodSync(file, 0o000);
    await expect(findStoredCopy(root, [here!, other])).rejects.toMatchObject({ code: 'EACCES' });
    expect(modeOf(file)).toBe(0o000);
    mkdirSync(moved, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(moved, path.basename(file)), 'photo');
    expect((await findStoredCopy(root, [here!, other]))?.id).toBe('other');
  });

  it('파일이나 폴더가 링크이거나 남이 쓸 수 있는 폴더면 없는 것으로 본다. 권한을 바꾸지 않는다', async () => {
    const { file, dir } = await saveCopy(db, 'photo');
    for (const target of [file, path.dirname(file), dir, root]) {
      const away = path.join(sb.base, 'away');
      renameSync(target, away);
      symlinkSync(away, target);
      expect(await findStoredCopy(root, rows(db)), target).toBeNull();
      rmSync(target);
      renameSync(away, target);
      expect(await findStoredCopy(root, rows(db))).not.toBeNull();
    }
    chmodSync(dir, 0o770);
    expect(await findStoredCopy(root, rows(db))).toBeNull();
    chmodSync(dir, 0o755);
    expect(await findStoredCopy(root, rows(db))).not.toBeNull();
    expect(modeOf(dir)).toBe(0o755);
  });
});

describe('내려받을 행', () => {
  it('물어본 행이 먼저고, 같은 기억과 같은 원본의 다른 행이 뒤따른다', async () => {
    const { memoryId } = await saveCopy(db, 'photo');
    const sibling = addSibling();
    await saveCopy(db, 'another', { memoryId });
    await saveCopy(db, 'photo');
    const first = rows(db)[0]!;
    expect(downloadableRowsOf(db, first.id).map((r) => r.id)).toEqual([first.id, sibling.id]);
    expect(downloadableRowsOf(db, sibling.id).map((r) => r.id)).toEqual([sibling.id, first.id]);
    expect(downloadableRowsOf(db, first.id)[0]).toEqual(first);
  });

  it('지운 기억의 행과 없는 id 는 똑같이 빈 목록이다', async () => {
    const { memoryId } = await saveCopy(db, 'photo');
    const { id } = rows(db)[0]!;
    forget(db, memoryId);
    expect(downloadableRowsOf(db, id)).toEqual([]);
    expect(downloadableRowsOf(db, '22222222-2222-4222-8222-222222222222')).toEqual([]);
  });
});
