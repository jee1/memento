/**
 * 복사본 정리 (#1937 단계 3, spec 10.6). 기동 때 한 번, 10분마다, wipe_memory 커밋 직후 돈다. 보관을 껐어도 행이 남았으면 돈다.
 * 그 파일을 쓰는 살아 있는 기억이 없으면 파일과 행을 지운다. 남은 행에서 다시 계산하므로 어디서 끊겨도 다음 차례가 잇는다.
 * 폴더와 표지를 만들지 않는다. 받는 폴더와 겹치거나 겹치는지 확인하지 못하면 아무것도 지우지 않고, 표지가 이 DB 의 것이 아닌 하위 폴더에서는 지우지 않고 알린다.
 */
import type Database from 'better-sqlite3';
import { mementoConfig } from '../../../shared/config/index.js';
import { logger } from '../../../shared/utils/logger.js';
import { attachmentRowsOfFile, findDeadAttachmentFiles } from '../repositories/memory-item-repository.js';
import { workerWrite } from './attachment-job-cleanup.js';
import { AttachmentError } from './attachment-errors.js';
import { inboxStep, storeStep, type FileStep } from './attachment-inbox-lane.js';
import { narrowOwnedDir } from './attachment-owned-dir.js';
import { attachmentStoreConflict } from './attachment-path-guard.js';
import { listStoredFileShas, markValueFor, pathExists, readStoreMark, removeStoredFile, resolveStoreRoot, storeDirFor, storeFolderFor, sweepStaleStages } from './attachment-store.js';
import { deleteStoredRows, hasStoreTable, storedFolders, storedShas } from './attachment-store-rows.js';

/** 호출은 330초 안에 끝나 이보다 오래된 임시 파일은 쓰는 이가 없다 */
const STALE_STAGE_MS = 60 * 60_000;
const WARN_EVERY_MS = 24 * 60 * 60_000;

/** clean 은 지울 것을 다 봤다. deferred 는 열린 트랜잭션, 잠금, 종료, 확인하지 못한 폴더 때문에 미뤘다. 나머지는 지우지 않고 알린 까닭이다 */
export type PurgeOutcome = 'inactive' | 'clean' | 'deferred' | 'undeletable' | 'overlap' | 'unsafe_dir' | 'mark';

const lastWarned = new Map<string, number>();

/** 같은 까닭은 하루 한 번. 프로세스가 새로 뜨면 다시 알린다 */
function warnDaily(where: string, outcome: PurgeOutcome, now: number, message: string, detail: Record<string, unknown> = {}): void {
  const key = `${outcome}:${where}`;
  const last = lastWarned.get(key);
  if (last !== undefined && now - last < WARN_EVERY_MS) return;
  lastWarned.set(key, now);
  logger.warn(message, { code: `attachment_store_${outcome}`, ...detail });
}

function isStoringEnabled(): boolean {
  return mementoConfig.attachmentsEnabled && mementoConfig.attachmentStoreMaxBytes > 0;
}

/**
 * 이 DB 가 보관 폴더를 쓴 적이 있거나 쓰는 중인지. 끄고 행이 없으면 제 하위 폴더의 표지만 읽어 본다.
 * 표지가 있으면 켰던 설치라, 끄기 전에 복사하다 죽어 남은 임시 파일을 정리가 지운다
 */
function activeStoreRoot(db: Database.Database): string | null {
  const root = possibleStoreRoot(db);
  if (!root) return null;
  return isStoringEnabled() || storedFolders(db).length > 0 || stateOf(db, root, storeFolderFor(db, root)) === 'match' ? root : null;
}

/** 이 DB 가 복사본을 가질 수 있는 자리. 메모리 DB 이거나 표가 없으면 null */
export function possibleStoreRoot(db: Database.Database): string | null {
  return hasStoreTable(db) ? resolveStoreRoot(db.name) : null;
}

function stateOf(db: Database.Database, root: string, folder: string) {
  const dir = storeDirFor(root, folder);
  return dir ? readStoreMark(dir, db.name) : 'mismatch';
}

type FileResult = 'done' | 'undeletable' | 'mark';

/** 쓰기 트랜잭션 하나 안: 폴더, 표지, 산 행을 다시 보고, 파일을 지운 뒤 죽은 행을 지운다. 시험이 바로 부른다 */
export function purgeFile(db: Database.Database, root: string, folder: string, sha256: string): FileResult {
  const dir = storeDirFor(root, folder);
  if (!dir || !narrowOwnedDir(root) || !narrowOwnedDir(dir) || readStoreMark(dir, db.name) !== 'match') return 'mark';
  const rows = attachmentRowsOfFile(db, folder, sha256);
  const dead = rows.filter((r) => !r.alive);
  if (dead.length === rows.length) {
    const removed = [...new Set(dead.map((r) => r.media_type))].map((type) => removeStoredFile(dir, sha256, type));
    if (removed.includes(false)) return 'undeletable';
  }
  deleteStoredRows(db, dead.map((r) => r.id));
  return 'done';
}

/** 이 DB 의 하위 폴더에 있으나 행이 없는 파일의 수를 알린다. 지우지 않는다: 옛 백업으로 DB 를 되돌리면 그 뒤의 복사본이 모두 이 꼴이 된다 */
function warnRowlessFiles(db: Database.Database, root: string): void {
  for (const folder of new Set([storeFolderFor(db, root), ...storedFolders(db)])) {
    const dir = storeDirFor(root, folder);
    if (!dir || readStoreMark(dir, db.name) !== 'match' || !narrowOwnedDir(dir)) continue;
    const known = storedShas(db, folder);
    const rowless = listStoredFileShas(dir).filter((sha) => !known.has(sha)).length;
    if (rowless > 0) logger.warn(`복사본 보관 폴더의 ${folder} 에 가리키는 기억이 없는 파일이 ${rowless}개 있습니다. 자동으로 지우지 않습니다.`, { code: 'attachment_store_rowless', files: rowless });
  }
}

const UNSAFE_DIR = '복사본 보관 폴더나 그 안의 이 DB 폴더가 링크이거나 서버 사용자의 0700 폴더가 아니어서 복사본을 쓰지도 지우지도 않습니다. 소유자와 권한(0700)을 확인하십시오.';

/**
 * 겹치면 그 까닭, 떨어졌으면 null, 확인하지 못했으면 undefined (#2153).
 * 받는 폴더와 보관 폴더는 멈춤뿐 아니라 EIO, ENOTCONN, EACCES 도 「겹치지 않음」 이 아니다: 틀리면 받는 폴더의 원본을 지운다.
 * 나머지 폴더의 오류는 적힌 경로로 견준다. 들어가지 못하는 backups 하나 때문에 지운 기억의 복사본이 남지 않게 한다
 */
async function overlapOf(storeDir: string, dbPath: string, signal?: AbortSignal): Promise<string | null | undefined> {
  const other: FileStep = (op, late) => storeStep(op, late, signal);
  const known = (step: FileStep): FileStep => (op, late) => step(op, late).catch((error: unknown) => {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    throw code === 'ENOENT' || code === 'ENOTDIR' ? error : new AttachmentError('attachment_unreadable');
  });
  const steps = { inbox: known((op, late) => inboxStep(op, late, signal)), store: known(other), other };
  try {
    return await attachmentStoreConflict({ storeDir, dbPath }, (folder) => steps[folder]);
  } catch (error) {
    if (error instanceof AttachmentError) return undefined;
    throw error;
  }
}

export async function runAttachmentPurge(db: Database.Database, opts: { now?: number; signal?: AbortSignal; reportRowless?: boolean } = {}): Promise<PurgeOutcome> {
  if (db.inTransaction) return 'deferred';
  const root = activeStoreRoot(db);
  if (!root) return 'inactive';
  const now = opts.now ?? Date.now();
  const conflict = await overlapOf(root, db.name, opts.signal);
  // 기다리는 사이 종료가 DB 를 닫았거나 다른 요청이 트랜잭션을 열었기도 하다
  if (opts.signal?.aborted || !db.open || db.inTransaction) return 'deferred';
  if (conflict === undefined) {
    warnDaily(root, 'deferred', now, '첨부 받는 폴더(MEMENTO_ATTACHMENT_INBOX_DIR)와 복사본 보관 폴더가 겹치는지 확인하지 못해 복사본 정리를 다음 차례로 미룹니다. 두 폴더의 연결과 권한을 확인하십시오.');
    return 'deferred';
  }
  if (conflict) {
    warnDaily(root, 'overlap', now, `${conflict} 그동안 복사본을 지우지 않습니다.`);
    return 'overlap';
  }
  const folders = storedFolders(db);
  // 폴더를 만지는 일은 모두 이 아래에 둔다. 확인만 해도 권한을 0700 으로 좁혀, 겹친 받는 폴더를 다른 계정이 읽지 못하게 된다
  if (narrowOwnedDir(root)) {
    sweepStaleStages(root, now - STALE_STAGE_MS);
    if (opts.reportRowless) warnRowlessFiles(db, root);
  } else if (pathExists(root)) {
    warnDaily(root, 'unsafe_dir', now, UNSAFE_DIR);
    return 'unsafe_dir';
  }
  const dead = findDeadAttachmentFiles(db);
  let outcome: PurgeOutcome = 'clean';
  for (const folder of folders) {
    const files = dead.filter((d) => d.store_folder === folder);
    const dir = storeDirFor(root, folder);
    if (!dir || readStoreMark(dir, db.name) !== 'match') {
      const mark = dir ? `하위 폴더가 없으면 0700 으로 만들고 표지(${folder}/.memento-store)에 다음 값을 적으십시오: ${markValueFor(dir, db.name)}` : '행의 폴더 이름을 확인하십시오.';
      warnDaily(folder, 'mark', now, `복사본 보관 폴더의 표지가 없거나 이 DB 의 것이 아니어서 복사본을 지우지 않습니다. 보관 디스크가 연결됐는지, 옛 파일이 그 폴더에 있는지 확인한 뒤 ${mark} (지우지 못한 파일 ${files.length}개). 이 DB 가 다른 DB 를 파일째 복사한 것이면 적지 마십시오. 원래 DB 의 복사본이 지워집니다.`);
      outcome = 'mark';
      continue;
    }
    if (!narrowOwnedDir(dir)) {
      warnDaily(folder, 'unsafe_dir', now, UNSAFE_DIR);
      outcome = 'unsafe_dir';
      continue;
    }
    for (const { sha256 } of files) {
      if (opts.signal?.aborted || !db.open) return 'deferred';
      const result = workerWrite(db, () => purgeFile(db, root, folder, sha256));
      if (result === 'deferred' || result === 'mark') return result;
      if (result === 'undeletable') {
        warnDaily(folder, 'undeletable', now, '지우지 못한 복사본이 있어 다음 정리가 다시 봅니다. 보관 폴더의 소유자와 권한(0700)을 확인하십시오.');
        outcome = 'undeletable';
      }
      // 한꺼번에 지운 기억이 많아도 다른 요청이 사이에 돈다
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
  return outcome;
}
