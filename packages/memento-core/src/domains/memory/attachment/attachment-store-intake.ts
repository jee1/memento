/**
 * remember 호출 하나의 복사본 보관 (#1937 단계 3, spec 10.1, 10.5). 파일과 행은 attachment-store.ts 가 다루고 여기서는 fs 를 쓰지 않는다.
 * 순서: 여유 확인 → 임시 파일(커밋 잠금 밖) → 기억을 쓰는 트랜잭션 안에서 제자리에 놓고 행 → 어디서 끝나든 임시 파일 정리.
 */
import type Database from 'better-sqlite3';
import { mementoConfig } from '../../../shared/config/index.js';
import { AttachmentError } from './attachment-errors.js';
import { hashOpenedAttachment, type OpenedInboxAttachment } from './attachment-path-guard.js';
import { hasStoredSize, storedMediaTypeOf, storedRowsOf } from './attachment-store-rows.js';
import {
  assertStoreRoom,
  discardStagedCopy,
  hasStoredFile,
  lacksRow,
  openStoreStage,
  placeHeldCopy,
  placeStagedCopy,
  resolveStoreRoot,
  storeFolderFor,
  undoStagedCopy,
  type HeldCopy,
  type StagedCopy,
} from './attachment-store.js';
import type { SpoolExt } from './attachment-transcription-job.js';

const MEDIA_TYPE_OF_AUDIO: Record<SpoolExt, string> = {
  wav: 'audio/wav',
  flac: 'audio/flac',
  ogg: 'audio/ogg',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
};

export const mediaTypeOfAudio = (ext: SpoolExt): string => MEDIA_TYPE_OF_AUDIO[ext];

/** 임시 파일까지 쓴 첨부 하나(staged), 또는 이미 보관한 파일과 같은 첨부 하나(held). 기억이 정해지면 CopyCommit 이 행을 남긴다 */
export type PendingCopy = ({ staged: StagedCopy } | { held: HeldCopy }) & {
  /** 받는 폴더 원본의 sha256 */
  sourceSha256: string;
  mediaType: string;
};

/** 이 호출의 보관 계획. 임시 파일은 made 에 쌓아 실패하면 모두 지운다 */
export interface StorePlan {
  root: string;
  dbName: string;
  maxBytes: number;
  made: PendingCopy[];
  /** 여유가 모자란 호출에서만 채운다. 이미 보관한 파일과 같은 첨부와 그 sha256 */
  held: Map<OpenedInboxAttachment, string>;
}

/** 보관을 켠 설치면 계획, 아니면 null. DB 폴더가 없는 지정(:memory:)은 표지에 적을 자리가 없어 보관하지 않는다 */
export function storePlanFor(dbName: string): StorePlan | null {
  const maxBytes = mementoConfig.attachmentStoreMaxBytes;
  const root = maxBytes > 0 ? resolveStoreRoot(dbName) : null;
  return root ? { root, dbName, maxBytes, made: [], held: new Map() } : null;
}

/**
 * 연 파일들의 크기로 디스크 여유를 본다. 보관 상한을 넘는 파일은 복사하지 않아 세지 않는다.
 * 모자라면 이미 보관한 파일과 같은 첨부를 빼고 다시 본다. 그런 첨부는 새 파일을 쓰지 않는다. 크기가 같은 행이 있는 첨부만 읽는다
 */
export async function assertRoomForCopies(plan: StorePlan, db: Database.Database, opened: readonly OpenedInboxAttachment[], signal?: AbortSignal): Promise<void> {
  const copied = opened.filter((file) => file.size <= plan.maxBytes);
  const assertRoom = async (files: readonly OpenedInboxAttachment[]): Promise<void> => {
    const total = files.reduce((sum, file) => sum + file.size, 0);
    if (total > 0) await assertStoreRoom(plan.root, plan.dbName, total, signal);
  };
  try {
    await assertRoom(copied);
  } catch (error) {
    if (!(error instanceof AttachmentError) || error.code !== 'attachment_storage_full') throw error;
    const folder = storeFolderFor(db, plan.root);
    for (const file of copied) {
      if (!hasStoredSize(db, folder, file.size)) continue;
      const sha256 = await hashOpenedAttachment(file, signal);
      if (storedMediaTypeOf(db, folder, sha256) !== null) plan.held.set(file, sha256);
    }
    if (plan.held.size === 0) throw error;
    await assertRoom(copied.filter((file) => !plan.held.has(file)));
  }
}

/** 이미 보관한 파일과 같은 첨부면 임시 파일 없이 true. 여유를 본 뒤 원본이 바뀌었으면 그 바이트의 여유는 보지 않았으므로 거절한다 */
export function reuseHeldCopy(plan: StorePlan, opened: OpenedInboxAttachment, source: { sha256: string; sizeBytes: number }, mediaType: string): boolean {
  const heldSha = plan.held.get(opened);
  if (heldSha === undefined) return false;
  if (heldSha !== source.sha256) throw new AttachmentError('attachment_storage_full');
  plan.made.push({ held: { root: plan.root, sha256: source.sha256, sizeBytes: source.sizeBytes }, sourceSha256: source.sha256, mediaType });
  return true;
}

/** 조각을 받아 임시 파일 하나를 쓴다. 실패하면 쓰는 쪽이 임시 파일을 지우고 던진다 */
export interface CopySink {
  write(chunk: Uint8Array): Promise<void>;
  /** 복사본을 두었으면 true, 읽은 바이트가 보관 상한을 넘었으면 false */
  finish(sourceSha256: string, mediaType: string): Promise<boolean>;
  discard(): Promise<void>;
}

/** 상한은 실제로 받은 바이트로 건다. 열 때 잰 크기는 그 뒤 파일이 자라면 맞지 않는다 */
export async function openCopySink(plan: StorePlan, signal?: AbortSignal): Promise<CopySink> {
  const stage = await openStoreStage(plan.root, signal, plan.dbName);
  let total = 0;
  return {
    async write(chunk) {
      const before = total;
      total += chunk.length;
      if (total <= plan.maxBytes) await stage.write(chunk);
      else if (before <= plan.maxBytes) await stage.discard();
    },
    async finish(sourceSha256, mediaType) {
      if (total > plan.maxBytes) return false;
      const staged = await stage.finish();
      plan.made.push({ staged, sourceSha256, mediaType });
      if (staged.sha256 !== sourceSha256) throw new AttachmentError('attachment_conversion_failed');
      return true;
    },
    discard: () => stage.discard(),
  };
}

/** 이미 메모리에 읽은 바이트(그림, PDF)를 임시 파일로 쓴다 */
export async function stageBytes(plan: StorePlan, bytes: Uint8Array, sourceSha256: string, mediaType: string, signal?: AbortSignal): Promise<boolean> {
  if (bytes.length > plan.maxBytes) return false;
  const sink = await openCopySink(plan, signal);
  await sink.write(bytes);
  return sink.finish(sourceSha256, mediaType);
}

/** 기억을 쓰는 쪽에 넘기는 복사본들. 그쪽은 타입만 알아, 첨부가 없는 호출은 fs 를 쓰는 이 모듈을 불러오지 않는다 */
export interface CopyCommit {
  /** 기억을 쓰는 트랜잭션 안에서 부른다. memoryId 는 실제로 남는 기억(새 기억이나 다시 확인된 기억)이다 */
  place(memoryId: string, createdAt: string): void;
  /** 그 기억이 지금 보관 폴더에 둔 복사본의 원본 sha256 들 */
  sourcesOf(memoryId: string): Set<string>;
  /**
   * 어디서 끝나든 부른다. 임시 파일을 지우고, 되돌려진 트랜잭션이 제자리에 놓은 파일을 새 쓰기 트랜잭션(write)에서 거둔다.
   * 커밋했으면 행이 있어 write 를 부르지 않는다. 거두지 못한 파일은 행 없는 파일로 남아 정리가 알린다
   */
  undo(write: (run: () => void) => Promise<void>): Promise<void>;
}

export function copyCommitFor(db: Database.Database, copies: readonly PendingCopy[]): CopyCommit {
  return {
    place(memoryId, createdAt) {
      for (const copy of copies) {
        const row = { memory_id: memoryId, role: 'full', source_sha256: copy.sourceSha256, created_at: createdAt } as const;
        if ('held' in copy) placeHeldCopy(db, copy.held, row);
        else placeStagedCopy(db, copy.staged, { ...row, media_type: copy.mediaType });
      }
    },
    sourcesOf: (memoryId) => storedSourcesOf(db, memoryId),
    async undo(write) {
      await discardStagedCopies(copies);
      const left = stagedOf(copies).filter((staged) => lacksRow(db, staged));
      if (left.length > 0) await write(() => left.forEach((staged) => undoStagedCopy(db, staged)));
    },
  };
}

const stagedOf = (copies: readonly PendingCopy[]): StagedCopy[] => copies.flatMap((copy) => ('staged' in copy ? [copy.staged] : []));

export async function discardStagedCopies(copies: readonly PendingCopy[]): Promise<void> {
  await Promise.all(stagedOf(copies).map(discardStagedCopy));
}

/**
 * 그 기억이 지금 보관 폴더에 둔 복사본의 원본 sha256 들. DB 이름이나 자리가 바뀌면 하위 폴더 이름도 바뀌지만 옛 복사본은 그대로 남는다.
 * 다른 하위 폴더의 행은 파일까지 본다: 보관 폴더 설정만 옮겼으면 행은 있고 파일은 없다
 */
export function storedSourcesOf(db: Database.Database, memoryId: string): Set<string> {
  const root = resolveStoreRoot(db.name);
  if (!root) return new Set();
  const folder = storeFolderFor(db, root);
  return new Set(storedRowsOf(db, memoryId).filter((row) => row.store_folder === folder || hasStoredFile(root, row)).map((row) => row.source_sha256));
}
