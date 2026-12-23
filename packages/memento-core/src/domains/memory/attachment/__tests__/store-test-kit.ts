/* eslint-disable security/detect-non-literal-fs-filename -- 시험 임시 폴더만 읽는다. */
/** 보관 시험의 공용 도구(#1937 단계 3). 행과 파일은 모두 보관 모듈의 저장 함수로 만든다. */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { createTestMemory } from '../../../../test/helpers/test-database.js';
import { openStoreStage, placeStagedCopy, resolveStoreRoot, storeDirFor, storedPathFor, storeFolderFor, undoStagedCopy, type StagedCopy } from '../attachment-store.js';
import type { StoredCopyRow } from '../attachment-store-rows.js';

export const PNG = 'image/png';
export const shaOf = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

export async function stage(root: string, bytes: Buffer | string): Promise<StagedCopy> {
  const out = await openStoreStage(root);
  await out.write(Buffer.from(bytes));
  return out.finish();
}

export function place(db: Database.Database, staged: StagedCopy, memoryId: string, mediaType = PNG): void {
  placeStagedCopy(db, staged, { memory_id: memoryId, role: 'full', source_sha256: staged.sha256, media_type: mediaType, created_at: '2026-12-23T00:00:00.000Z' });
}

/** 이 DB 의 저장이 쓰는 하위 폴더 */
export const dirOf = (db: Database.Database, root = resolveStoreRoot(db.name)!) => storeDirFor(root, storeFolderFor(db, root))!;

/** remember 가 할 일의 보관 몫: 임시 파일, 쓰기 트랜잭션 안의 기억과 행, 끝나면 되돌리기 */
export async function saveCopy(db: Database.Database, bytes: Buffer | string, opts: { memoryId?: string; mediaType?: string; type?: 'working' | 'episodic'; root?: string } = {}) {
  const root = opts.root ?? resolveStoreRoot(db.name)!;
  const staged = await stage(root, bytes);
  let memoryId = opts.memoryId ?? '';
  try {
    db.transaction(() => {
      memoryId ||= createTestMemory(db, { content: `사진 ${staged.sha256.slice(0, 8)} ${Math.random()}`, type: opts.type ?? 'episodic' });
      place(db, staged, memoryId, opts.mediaType);
    }).immediate();
  } finally {
    db.transaction(() => undoStagedCopy(db, staged)).immediate();
  }
  const dir = dirOf(db, root);
  return { memoryId, file: storedPathFor(dir, staged.sha256, opts.mediaType ?? PNG)!, sha256: staged.sha256, root, dir };
}

export function forget(db: Database.Database, memoryId: string): void {
  db.prepare("UPDATE memory_item SET is_deleted = 1, deleted_at = '2026-12-23T00:00:00.000Z' WHERE id = ?").run(memoryId);
}

export const rows = (db: Database.Database) => db.prepare('SELECT * FROM memory_attachment ORDER BY rowid').all() as StoredCopyRow[];
export const modeOf = (p: string) => statSync(p).mode & 0o777;

/** 폴더 아래 모든 파일의 상대 경로 */
export function filesUnder(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((e) => !e.isDirectory())
    .map((e) => path.relative(root, path.join(e.parentPath, e.name)))
    .sort();
}

/** 원본이 그대로인지 견줄 값: 이름, inode, 고친 시각, 바이트 */
export function fingerprint(dir: string) {
  return filesUnder(dir).map((name) => {
    const file = path.join(dir, name);
    const st = statSync(file);
    return { name, ino: st.ino, mtimeMs: st.mtimeMs, mode: st.mode, sha256: shaOf(readFileSync(file)) };
  });
}
