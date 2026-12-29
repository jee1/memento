/**
 * 복사본 내려받기 (#1937 spec 10.7). 입력은 행 id 뿐이고 경로를 받지 않는다. 인증은 부르는 라우트가 한다.
 * 파일 일은 모두 storeStep 의 줄에 선다. 멈춘 보관 디스크는 10초에 끊고, 도는 일 하나만 스레드를 잡는다.
 */
import path from 'node:path';
import type Database from 'better-sqlite3';
import { logger } from '../../../shared/utils/logger.js';
import { downloadableRowsOf } from '../repositories/memory-item-repository.js';
import { AttachmentError } from './attachment-errors.js';
import { closeStoreHandle, storeStep } from './attachment-inbox-lane.js';
import { findStoredCopy, openStoredCopy, possibleStoreRoot, storedFileOf } from './attachment-store.js';
import { overlapOf } from './attachment-store-purge.js';
import type { StoredCopyRow } from './attachment-store-rows.js';

const ROW_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** 1GiB 를 보내는 동안 RSS 증가가 256KB 조각은 73~108MiB, 64KB 조각은 66~71MiB 였다(상한 100MB) */
const CHUNK_BYTES = 64 * 1024;
/** 줄에서 기다린 시간까지 센, 첫 바이트를 보내기 전의 상한 */
const OPEN_LIMIT_MS = 30_000;

type CopyHandle = NonNullable<Awaited<ReturnType<typeof openStoredCopy>>>;

export type AttachmentDownload =
  | {
      kind: 'ready';
      fileName: string;
      mediaType: string;
      sizeBytes: number;
      /** 연 파일을 조각으로 읽는다. 파일이 짧아졌으면 던진다. signal 은 받는 쪽이 끊었을 때 */
      chunks(signal?: AbortSignal): AsyncGenerator<Buffer>;
      /** 읽었든 안 읽었든 반드시 부른다. 여러 번 불러도 된다 */
      close(): void;
    }
  /** 없는 id, 지운 기억, 사라진 파일. 까닭을 가르지 않는다 */
  | { kind: 'not_found' }
  /** 폴더가 멈췄거나 겹쳐서 파일을 열지 않았다 */
  | { kind: 'unavailable' };

const NOT_FOUND = { kind: 'not_found' } as const;
const UNAVAILABLE = { kind: 'unavailable' } as const;

export async function openAttachmentDownload(db: Database.Database, id: string, signal?: AbortSignal): Promise<AttachmentDownload> {
  if (!ROW_ID.test(id)) return NOT_FOUND;
  const root = possibleStoreRoot(db);
  const rows = root ? downloadableRowsOf(db, id) : [];
  if (!root || rows.length === 0) return NOT_FOUND;
  const limit = AbortSignal.any([AbortSignal.timeout(OPEN_LIMIT_MS), ...(signal ? [signal] : [])]);
  // 겹친 자리의 파일은 사용자의 원본일 수 있다. 여는 일은 폴더 권한도 좁히므로 그보다 먼저 본다
  const conflict = await overlapOf(root, db.name, limit);
  if (conflict !== null) {
    if (conflict) logger.warn(`${conflict} 그동안 복사본을 내려받지 못합니다.`, { code: 'attachment_store_overlap' });
    return UNAVAILABLE;
  }
  try {
    return await openRow(db, root, rows, id, limit);
  } catch (error) {
    if (error instanceof AttachmentError) return UNAVAILABLE;
    throw error;
  }
}

async function openRow(db: Database.Database, root: string, rows: StoredCopyRow[], id: string, limit: AbortSignal): Promise<AttachmentDownload> {
  const row = await storeStep(() => findStoredCopy(root, rows), undefined, limit);
  if (!row) return NOT_FOUND;
  const handle = await storeStep(() => openStoredCopy(root, row), (late) => late && closeStoreHandle(late), limit);
  if (!handle) return NOT_FOUND;
  let closed = false;
  const close = (): void => {
    if (!closed) closeStoreHandle(handle);
    closed = true;
  };
  // 폴더를 기다리는 사이 기억이 지워졌거나 종료가 DB 를 닫았기도 하다
  if (!db.open || !downloadableRowsOf(db, id).some((r) => r.id === row.id)) {
    close();
    return db.open ? NOT_FOUND : UNAVAILABLE;
  }
  return {
    kind: 'ready',
    fileName: `${row.sha256.slice(0, 12)}${path.extname(storedFileOf(root, row)!)}`,
    mediaType: row.media_type,
    sizeBytes: row.size_bytes,
    chunks: (signal) => readChunks(handle, row.size_bytes, signal),
    close,
  };
}

async function* readChunks(handle: CopyHandle, sizeBytes: number, signal?: AbortSignal): AsyncGenerator<Buffer> {
  for (let at = 0; at < sizeBytes;) {
    const buffer = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, sizeBytes - at));
    const { bytesRead } = await storeStep(() => handle.read(buffer, 0, buffer.length, at), undefined, signal);
    if (bytesRead === 0) throw new Error('stored copy shrank while it was being sent');
    at += bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}
