/**
 * 복사본 정리 (#1937 단계 3, spec 10.6). 기동 때 한 번, 10분마다, wipe_memory 커밋 직후 돈다. 보관을 껐어도 행이 남았으면 돈다.
 * 그 파일을 쓰는 살아 있는 기억이 없으면 파일과 행을 지운다. 남은 행에서 다시 계산하므로 어디서 끊겨도 다음 차례가 잇는다.
 * 폴더와 표지를 만들지 않는다. 받는 폴더와 겹치거나 표지가 이 DB 의 것이 아니면 아무것도 지우지 않고 알린다.
 */
import type Database from 'better-sqlite3';
import { mementoConfig } from '../../../shared/config/index.js';
import { logger } from '../../../shared/utils/logger.js';
import { attachmentRowsBySha, findDeadAttachmentShas } from '../repositories/memory-item-repository.js';
import { workerWrite } from './attachment-job-cleanup.js';
import { narrowOwnedDir } from './attachment-owned-dir.js';
import { attachmentStoreConflict } from './attachment-path-guard.js';
import { listStoredFileShas, markValueFor, readStoreMark, removeStoredFile, resolveStoreRoot, sweepStaleStages } from './attachment-store.js';
import { countStoredRows, deleteStoredRows, hasStoreTable, storedShas } from './attachment-store-rows.js';

/** 호출은 330초 안에 끝나 이보다 오래된 임시 파일은 쓰는 이가 없다 */
const STALE_STAGE_MS = 60 * 60_000;
const WARN_EVERY_MS = 24 * 60 * 60_000;

/** clean 은 지울 것을 다 봤다. deferred 는 열린 트랜잭션이나 잠금으로 미뤘다. 나머지는 지우지 않고 알린 까닭이다 */
export type PurgeOutcome = 'inactive' | 'clean' | 'deferred' | 'undeletable' | 'overlap' | 'unsafe_dir' | 'mark';

const lastWarned = new Map<string, number>();

/** 같은 까닭은 하루 한 번. 프로세스가 새로 뜨면 다시 알린다 */
function warnDaily(root: string, outcome: PurgeOutcome, now: number, message: string, detail: Record<string, unknown> = {}): void {
  const key = `${outcome}:${root}`;
  const last = lastWarned.get(key);
  if (last !== undefined && now - last < WARN_EVERY_MS) return;
  lastWarned.set(key, now);
  logger.warn(message, { code: `attachment_store_${outcome}`, ...detail });
}

function isStoringEnabled(): boolean {
  return mementoConfig.attachmentsEnabled && mementoConfig.attachmentStoreMaxBytes > 0;
}

/** 이 DB 가 보관 폴더를 쓴 적이 있거나 쓰는 중인지. 아니면 폴더를 들여다보지도 않는다 */
export function activeStoreRoot(db: Database.Database): string | null {
  const root = resolveStoreRoot(db.name);
  if (!root || !hasStoreTable(db)) return null;
  return isStoringEnabled() || countStoredRows(db) > 0 || readStoreMark(root, db.name) === 'match' ? root : null;
}

type ShaResult = 'done' | 'undeletable' | 'mark';

/** 쓰기 트랜잭션 하나 안: 표지와 산 행을 다시 보고, 파일을 지운 뒤 죽은 행을 지운다 */
function purgeSha(db: Database.Database, root: string, sha256: string): ShaResult {
  if (!narrowOwnedDir(root) || readStoreMark(root, db.name) !== 'match') return 'mark';
  const rows = attachmentRowsBySha(db, sha256);
  const dead = rows.filter((r) => !r.alive);
  if (dead.length === rows.length) {
    const removed = [...new Set(dead.map((r) => r.media_type))].map((type) => removeStoredFile(root, sha256, type));
    if (removed.includes(false)) return 'undeletable';
  }
  deleteStoredRows(db, dead.map((r) => r.id));
  return 'done';
}

/** 제자리에 있으나 행이 없는 파일의 수를 알린다. 지우지 않는다: 옛 백업으로 DB 를 되돌리면 그 뒤의 복사본이 모두 이 꼴이 된다 */
function warnRowlessFiles(db: Database.Database, root: string): void {
  const known = storedShas(db);
  const rowless = listStoredFileShas(root).filter((sha) => !known.has(sha)).length;
  if (rowless > 0) logger.warn(`복사본 보관 폴더에 가리키는 기억이 없는 파일이 ${rowless}개 있습니다. 자동으로 지우지 않습니다.`, { code: 'attachment_store_rowless', files: rowless });
}

export async function runAttachmentPurge(db: Database.Database, opts: { now?: number; signal?: AbortSignal; reportRowless?: boolean } = {}): Promise<PurgeOutcome> {
  if (db.inTransaction) return 'deferred';
  const root = activeStoreRoot(db);
  if (!root) return 'inactive';
  const now = opts.now ?? Date.now();
  const conflict = await attachmentStoreConflict({ storeDir: root, dbPath: db.name });
  if (conflict) {
    warnDaily(root, 'overlap', now, `${conflict} 그동안 복사본을 지우지 않습니다.`);
    return 'overlap';
  }
  // 폴더를 만지는 일은 모두 이 아래에 둔다. 확인만 해도 권한을 0700 으로 좁혀, 겹친 받는 폴더를 다른 계정이 읽지 못하게 된다
  if (narrowOwnedDir(root)) {
    sweepStaleStages(root, now - STALE_STAGE_MS);
    if (opts.reportRowless && readStoreMark(root, db.name) === 'match') warnRowlessFiles(db, root);
  } else if (countStoredRows(db) > 0 && readStoreMark(root, db.name) !== 'missing') {
    warnDaily(root, 'unsafe_dir', now, '복사본 보관 폴더가 링크이거나 서버 사용자의 것이 아니어서 복사본을 지우지 않습니다. 소유자와 권한(0700)을 확인하십시오.');
    return 'unsafe_dir';
  }
  if (countStoredRows(db) === 0) return 'clean';
  const dead = findDeadAttachmentShas(db);
  if (readStoreMark(root, db.name) !== 'match') {
    warnDaily(root, 'mark', now, `복사본 보관 폴더의 표지(.memento-store)가 없거나 이 DB 의 것이 아니어서 복사본을 지우지 않습니다. 보관 디스크가 연결됐는지, 옛 파일이 이 폴더에 있는지 확인한 뒤 표지에 다음 값을 적으십시오: ${markValueFor(root, db.name)} (지우지 못한 파일 ${dead.length}개). 다른 DB 와 함께 쓰는 폴더면 적지 말고 MEMENTO_ATTACHMENT_STORE_DIR 로 폴더를 따로 정하십시오.`);
    return 'mark';
  }
  let outcome: PurgeOutcome = 'clean';
  for (const sha256 of dead) {
    if (opts.signal?.aborted || !db.open) return 'deferred';
    const result = workerWrite(db, () => purgeSha(db, root, sha256));
    if (result === 'deferred' || result === 'mark') return result;
    if (result === 'undeletable') outcome = 'undeletable';
    // 한꺼번에 지운 기억이 많아도 다른 요청이 사이에 돈다
    await new Promise((resolve) => setImmediate(resolve));
  }
  if (outcome === 'undeletable') warnDaily(root, outcome, now, '지우지 못한 복사본이 있어 다음 정리가 다시 봅니다. 보관 폴더의 소유자와 권한(0700)을 확인하십시오.');
  return outcome;
}
