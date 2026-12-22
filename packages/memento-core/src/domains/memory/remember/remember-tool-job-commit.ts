/** 첨부 작업(받아쓰기, 그림 설명)이 딸린 기억의 커밋을 한 줄로 세운다 (#1937 spec 19.1 규칙 2, 21.2). 두 종류가 같은 줄을 쓴다 */
import type Database from 'better-sqlite3';
import { AttachmentError } from '../attachment/attachment-errors.js';
import { DatabaseUtils } from '../../../shared/utils/database.js';

let commitChain: Promise<unknown> = Promise.resolve();
/** 열린 트랜잭션을 기다리는 상한. 쓰기 트랜잭션은 보통 수 ms 이고 BUSY 재시도를 다 써도 수 초 안이다 */
export const OPEN_TRANSACTION_WAIT_MS = 30_000;

/**
 * 한 프로세스 안의 작업이 딸린 기억 쓰기를 하나씩 돌린다. runTransaction 은 열린 트랜잭션에 합류해 실패해도 되돌리지 않으므로,
 * 남의 트랜잭션이 끝나기를 기다린 뒤 같은 틱에서 run 의 BEGIN 까지 간다. 합류하면 같은 첨부나 대기열로 던져도 기억 행이 남의 커밋에 실린다.
 * run 은 BEGIN 전에 await 하지 않아야 한다. 프로세스 사이는 BEGIN IMMEDIATE 가 줄 세운다
 */
export function withJobCommitLock<T>(db: Database.Database, run: () => Promise<T>, maxWaitMs = OPEN_TRANSACTION_WAIT_MS): Promise<T> {
  const turn = async (): Promise<T> => {
    // 끝나지 않는 트랜잭션에 묶여 커밋 줄 전체가 서지 않게 상한을 둔다. 넘으면 기억도 작업도 없이 attachment_busy(사본은 부르는 쪽이 지운다)
    const deadline = Date.now() + maxWaitMs;
    while (DatabaseUtils.isInTransaction(db) || db.inTransaction) {
      if (Date.now() >= deadline) throw new AttachmentError('attachment_busy');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return run();
  };
  const next = commitChain.then(turn, turn);
  commitChain = next.catch(() => undefined);
  return next;
}

/** 커밋한 뒤 일꾼을 깨운다. 깨우지 못해도 일꾼이 60초마다 대기열을 본다 */
export function wakeWorker(worker: { wake(): void } | null | undefined): void {
  try {
    worker?.wake();
  } catch {
    // 일꾼의 다음 차례가 맡는다
  }
}
