/**
 * remember 호출 하나의 복사본 보관 (#1937 단계 3, spec 10.1, 10.5). 파일과 행은 attachment-store.ts 가 다루고 여기서는 fs 를 쓰지 않는다.
 * 순서: 여유 확인 → 임시 파일(커밋 잠금 밖) → 기억을 쓰는 트랜잭션 안에서 제자리에 놓고 행 → 어디서 끝나든 임시 파일 정리.
 */
import type Database from 'better-sqlite3';
import { mementoConfig } from '../../../shared/config/index.js';
import { AttachmentError } from './attachment-errors.js';
import { storedSourceShas } from './attachment-store-rows.js';
import { assertStoreRoom, discardStagedCopy, lacksRow, openStoreStage, placeStagedCopy, resolveStoreRoot, storeFolderFor, undoStagedCopy, type StagedCopy } from './attachment-store.js';
import type { SpoolExt } from './attachment-transcription-job.js';

const MEDIA_TYPE_OF_AUDIO: Record<SpoolExt, string> = {
  wav: 'audio/wav',
  flac: 'audio/flac',
  ogg: 'audio/ogg',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
};

export const mediaTypeOfAudio = (ext: SpoolExt): string => MEDIA_TYPE_OF_AUDIO[ext];

/** 임시 파일까지 쓴 첨부 하나. 기억이 정해지면 CopyCommit 이 제자리에 놓는다 */
export interface PendingCopy {
  staged: StagedCopy;
  /** 받는 폴더 원본의 sha256 */
  sourceSha256: string;
  mediaType: string;
}

/** 이 호출의 보관 계획. 임시 파일은 made 에 쌓아 실패하면 모두 지운다 */
export interface StorePlan {
  root: string;
  maxBytes: number;
  made: PendingCopy[];
}

/** 보관을 켠 설치면 계획, 아니면 null. DB 폴더가 없는 지정(:memory:)은 표지에 적을 자리가 없어 보관하지 않는다 */
export function storePlanFor(dbName: string): StorePlan | null {
  const maxBytes = mementoConfig.attachmentStoreMaxBytes;
  const root = maxBytes > 0 ? resolveStoreRoot(dbName) : null;
  return root ? { root, maxBytes, made: [] } : null;
}

/** 연 파일들의 크기로 디스크 여유를 본다. 보관 상한을 넘는 파일은 복사하지 않아 세지 않는다 */
export async function assertRoomForCopies(plan: StorePlan, dbName: string, sizes: readonly number[]): Promise<void> {
  const total = sizes.filter((size) => size <= plan.maxBytes).reduce((sum, size) => sum + size, 0);
  if (total > 0) await assertStoreRoom(plan.root, dbName, total);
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
  const stage = await openStoreStage(plan.root, signal);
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
      for (const { staged, sourceSha256, mediaType } of copies) {
        placeStagedCopy(db, staged, { memory_id: memoryId, role: 'full', source_sha256: sourceSha256, media_type: mediaType, created_at: createdAt });
      }
    },
    sourcesOf: (memoryId) => storedSourcesOf(db, memoryId),
    async undo(write) {
      discardStagedCopies(copies);
      const left = copies.filter((c) => lacksRow(db, c.staged));
      if (left.length > 0) await write(() => left.forEach((c) => undoStagedCopy(db, c.staged)));
    },
  };
}

export function discardStagedCopies(copies: readonly PendingCopy[]): void {
  for (const { staged } of copies) discardStagedCopy(staged);
}

/** 그 기억이 지금 보관 폴더에 둔 복사본의 원본 sha256 들 */
export function storedSourcesOf(db: Database.Database, memoryId: string): Set<string> {
  const root = resolveStoreRoot(db.name);
  return root ? storedSourceShas(db, memoryId, storeFolderFor(db, root)) : new Set();
}
