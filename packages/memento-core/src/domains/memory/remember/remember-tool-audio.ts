/**
 * remember 의 소리 작업 넣기와 같은 소리 응답 (#1937 단계 4, spec 19.1 규칙 2, 19.2).
 * fs 와 자식 프로세스를 쓰지 않아 정적으로 불러도 된다(사본 뜨기는 remember-tool-attachments 가 첨부 호출에서만 불러온다).
 */
import type Database from 'better-sqlite3';
import { AttachmentError } from '../attachment/attachment-errors.js';
import { DatabaseUtils } from '../../../shared/utils/database.js';
import {
  assertQueueRoom,
  findSameAudio,
  insertTranscriptionJob,
  type SameAudioHit,
  type SameAudioKey,
} from '../attachment/attachment-transcription-job.js';
import type { SpooledAudio } from '../attachment/attachment-stt-intake.js';

/** 기억 행과 같은 트랜잭션에서 넣을 작업 하나 */
export interface AudioJobPlan {
  spooled: SpooledAudio;
  /** 만들 때 남은 글자 예산(19.1 규칙 4) */
  textBudget: number;
  key: SameAudioKey;
  /** 같은 소리로 걸렸을 때 응답의 unsaved: 이번 호출이 보낸 인자 이름(type 밖) */
  unsaved: string[];
}

/** 넣는 트랜잭션 안에서 같은 소리를 다시 찾아 걸렸다. 트랜잭션을 되돌리고 같은 소리 응답으로 바꾼다 */
class SameAudioRaceError extends Error {
  constructor(readonly hit: SameAudioHit) {
    super('same_audio');
    this.name = 'SameAudioRaceError';
  }
}

let commitChain: Promise<unknown> = Promise.resolve();
/** 열린 트랜잭션을 기다리는 상한. 쓰기 트랜잭션은 보통 수 ms 이고 BUSY 재시도를 다 써도 수 초 안이다 */
const OPEN_TRANSACTION_WAIT_MS = 30_000;

/**
 * 한 프로세스 안의 소리 기억 쓰기를 하나씩 돌린다. runTransaction 은 열린 트랜잭션에 합류해, 같은 소리를 동시에 보낸 두 호출이
 * 한 트랜잭션에 섞이면 걸린 쪽의 기억 행이 남의 트랜잭션에 남아 함께 커밋된다. 프로세스 사이는 BEGIN IMMEDIATE 가 줄 세운다
 */
function withAudioCommitLock<T>(run: () => Promise<T>): Promise<T> {
  const next = commitChain.then(run, run);
  commitChain = next.catch(() => undefined);
  return next;
}

/** 기억 행을 쓴 트랜잭션 안에서 부른다. 같은 소리를 동시에 두 번 보낸 경합과 대기열 상한을 여기서 다시 막는다 */
export function enqueueAudioJob(db: Database.Database, memoryId: string, plan: AudioJobPlan, createdAt: string): void {
  const hit = findSameAudio(db, plan.key);
  if (hit) throw new SameAudioRaceError(hit);
  insertTranscriptionJob(db, {
    id: plan.spooled.jobId,
    memoryId,
    sha256: plan.spooled.sha256,
    spoolExt: plan.spooled.ext,
    sizeBytes: plan.spooled.sizeBytes,
    durationMs: plan.spooled.durationMs,
    textBudget: plan.textBudget,
    createdAt,
  });
}

/** 같은 소리 응답(19.1 규칙 2). 그 기억의 본문과 version 은 바꾸지 않고, 이번 호출의 인자는 하나도 저장하지 않는다 */
export function sameAudioPayload(hit: SameAudioHit, unsaved: readonly string[]): Record<string, unknown> {
  return {
    memory_id: hit.memoryId,
    deduplicated: { reason: 'same_audio', type: hit.type, transcription: hit.state, privacy_scope: hit.privacyScope },
    unsaved,
    message: `같은 소리를 품은 기억이 있어 새 기억을 만들지 않았습니다: ${hit.memoryId}. 보낸 인자는 저장하지 않았습니다. 덧붙일 글은 이 memory_id 로 갱신하십시오`,
  };
}

/**
 * 소리 기억을 커밋 잠금 안에서 쓰고 일꾼을 깨운다. runTransaction 은 열린 트랜잭션에 합류해 실패해도 되돌리지 않으므로,
 * 남의 트랜잭션이 끝나기를 기다린 뒤 같은 틱에서 사전 확인과 BEGIN 을 한다: 합류하면 같은 소리나 대기열로 던져도 기억 행이 남의 커밋에 실린다.
 * 사전 확인은 어긋난 표지를 지우는 쓰기라 짧은 동기 트랜잭션으로 감싼다. 트랜잭션 안의 확인(enqueueAudioJob)은 프로세스 사이 경합만 막는다
 */
export async function persistAudioMemory<T>(
  db: Database.Database,
  plan: AudioJobPlan,
  persist: () => Promise<T>,
  worker: { wake(): void } | null | undefined,
  maxWaitMs = OPEN_TRANSACTION_WAIT_MS,
): Promise<{ stored: T } | { sameAudio: Record<string, unknown> }> {
  let stored: T;
  try {
    stored = await withAudioCommitLock(async () => {
      // 끝나지 않는 트랜잭션에 묶여 커밋 줄 전체가 서지 않게 상한을 둔다. 넘으면 기억도 작업도 없이 attachment_busy(사본은 부르는 쪽이 지운다)
      const deadline = Date.now() + maxWaitMs;
      while (DatabaseUtils.isInTransaction(db) || db.inTransaction) {
        if (Date.now() >= deadline) throw new AttachmentError('attachment_busy');
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      // 여기부터 persist 의 BEGIN 까지 await 가 없다
      db.transaction(() => {
        const hit = findSameAudio(db, plan.key);
        if (hit) throw new SameAudioRaceError(hit);
        assertQueueRoom(db);
      })();
      return persist();
    });
  } catch (error) {
    // 같은 소리를 동시에 두 번 보낸 경합: 기억 행은 쓰지 않았거나 되돌려졌다
    if (error instanceof SameAudioRaceError) return { sameAudio: sameAudioPayload(error.hit, plan.unsaved) };
    throw error;
  }
  try {
    worker?.wake();
  } catch {
    // 깨우지 못해도 일꾼이 60초마다 대기열을 본다
  }
  return { stored };
}
