/**
 * 첨부를 붙인 remember, 기동 검사, 복사본 정리가 받는 폴더에 하는 파일 일을 프로세스 전체에서 한 번에 하나만 돌린다 (#2149, #2153).
 * 멈춘 마운트의 파일 일은 취소되지 않고 스레드를 잡는다. 여기서 잡히는 스레드는 하나를 넘지 않는다.
 * 보관 폴더처럼 받는 폴더가 아닌 경로는 storeStep 의 줄에 선다. 다른 디스크가 멈춘 것을 받는 폴더의 멈춤으로 세면 멀쩡한 첨부를 거절한다.
 * 복사본을 쓰는 일은 copyStep 의 줄에 선다. 이 줄은 멈춤을 판정하지 않고 호출 전체 상한에서만 끊는다.
 * 위치 조회의 줄(attachment-probe-lane.ts)과 따로 둔다. 합치면 느린 읽기 하나가 위치 조회의 500ms 를 다 쓴다.
 */
import { logger } from '../../../shared/utils/logger.js';
import { AttachmentError, type AttachmentErrorCode } from './attachment-errors.js';

/** 파일 일 하나가 이 시간 안에 돌아오지 않으면 폴더가 멈춘 것으로 본다. 줄에서 기다린 시간은 세지 않는다. 값의 근거는 spec 682 의 4.3 */
const STALL_MS = 10_000;
/** 임시 파일 치우기를 기다리는 상한. 넘으면 답을 먼저 주고 치우기는 줄에 남는다 */
const CLEANUP_WAIT_MS = 1000;

/** 파일 일 하나를 돌리는 법. late 는 포기한 뒤에 돌아온 값을 치운다 */
export type FileStep = <T>(op: () => Promise<T>, late?: (value: NoInfer<T>) => void) => Promise<T>;

interface Step {
  run: () => Promise<void>;
  giveUp: () => void;
}

interface Lane {
  folder: string;
  /** 일 하나의 멈춤 상한. null 이면 멈춤을 판정하지 않는다 */
  stallMs: number | null;
  waiting: Step[];
  /** 닫기는 포기하지 않는다. 멈춘 동안 쌓였다가 폴더가 돌아오면 먼저 돈다 */
  closing: Step[];
  busy: boolean;
  stalled: boolean;
  /** 호출 전체 상한에서 끊은 일이 아직 돌아오지 않았다 */
  abandoned: boolean;
}

const createLane = (folder: string, stallMs: number | null = STALL_MS): Lane => ({ folder, stallMs, waiting: [], closing: [], busy: false, stalled: false, abandoned: false });
const inboxLane = createLane('첨부 받는 폴더가');
const storeLane = createLane('복사본 보관 폴더나 서버가 쓰는 폴더가');
const copyLane = createLane('복사본 보관 폴더가', null);

async function runOne(lane: Lane, step: Step): Promise<void> {
  const { stallMs } = lane;
  if (stallMs === null) return step.run();
  let settled = false;
  const timer = setTimeout(() => {
    // 이벤트 루프가 막혔다 풀리면 이미 끝난 일보다 타이머가 먼저 온다. 끝난 일을 받을 차례를 한 번 준 뒤 판정한다
    setImmediate(() => {
      if (settled) return;
      lane.stalled = true;
      logger.warn(`${lane.folder} 응답하지 않아 기다리던 파일 일을 포기한다`, { limitMs: stallMs });
      for (const given of [step, ...lane.waiting.splice(0)]) given.giveUp();
    });
  }, stallMs);
  await step.run();
  settled = true;
  lane.stalled = false;
  clearTimeout(timer);
}

async function drain(lane: Lane): Promise<void> {
  if (lane.busy) return;
  lane.busy = true;
  const take = (): Step | undefined => lane.closing.shift() ?? lane.waiting.shift();
  for (let next = take(); next; next = take()) await runOne(lane, next);
  lane.busy = false;
}

/** 받는 폴더의 파일 일. 규칙은 laneStep */
export function inboxStep<T>(op: () => Promise<T>, late?: (value: NoInfer<T>) => void, signal?: AbortSignal): Promise<T> {
  return laneStep(inboxLane, op, late, signal);
}

/** 복사본 정리가 보관 폴더, DB 옆 폴더, 정적 경로를 확인할 때, 조회가 복사본의 상태를 볼 때, 내려받기가 복사본을 읽을 때 쓴다. 규칙은 laneStep */
export function storeStep<T>(op: () => Promise<T>, late?: (value: NoInfer<T>) => void, signal?: AbortSignal): Promise<T> {
  return laneStep(storeLane, op, late, signal);
}

/**
 * remember 가 복사본의 임시 파일에 하는 일(spec 10.5). 10초 기준을 두지 않는다: 느린 디스크의 datasync 는 그보다 오래 걸리기도 한다.
 * 멈춘 디스크에서는 도는 일 하나만 스레드를 잡고, 기다리던 일과 새 일은 저마다의 호출 전체 상한(signal)에서 끝난다
 */
export function copyStep<T>(op: () => Promise<T>, signal?: AbortSignal, late?: (value: NoInfer<T>) => void): Promise<T> {
  return laneStep(copyLane, op, late, signal);
}

/**
 * 복사본의 임시 파일 치우기. 같은 줄에 서서, 끊은 일이 돌아온 다음에 돈다. 던지지 않는다.
 * 끊은 일이 아직 돌아오지 않았으면 기다리지 않는다. 아니면 끝날 때까지 기다리되 CLEANUP_WAIT_MS 를 넘기지 않는다
 */
export function copyCleanup(run: () => Promise<void>): Promise<void> {
  return new Promise((resolve) => {
    if (copyLane.abandoned) resolve();
    const timer = setTimeout(resolve, CLEANUP_WAIT_MS);
    copyLane.closing.push({
      run: async () => {
        await run().catch(() => undefined);
        clearTimeout(timer);
        resolve();
      },
      giveUp: () => undefined,
    });
    void drain(copyLane);
  });
}

/**
 * 줄에 서서 파일 일 하나를 돌린다. 폴더가 멈췄으면 attachment_inbox_not_responding 이고, 멈춘 동안의 새 일은 파일에 닿지 않고 바로 거절한다.
 * 호출 전체 상한(signal)이 지나면 기다리던 차례나 도는 일을 두고 바로 attachment_conversion_timeout 으로 끝낸다
 */
function laneStep<T>(lane: Lane, op: () => Promise<T>, late?: (value: NoInfer<T>) => void, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) return Promise.reject(new AttachmentError('attachment_conversion_timeout'));
  if (lane.stalled) return Promise.reject(new AttachmentError('attachment_inbox_not_responding'));
  return new Promise((resolve, reject) => {
    let given = false;
    let running = false;
    const give = (code: AttachmentErrorCode): void => {
      given = true;
      signal?.removeEventListener('abort', onAbort);
      reject(new AttachmentError(code));
    };
    const onAbort = (): void => {
      lane.abandoned ||= running;
      give('attachment_conversion_timeout');
    };
    signal?.addEventListener('abort', onAbort);
    lane.waiting.push({
      run: async () => {
        if (given) return;
        running = true;
        try {
          const value = await op();
          if (given) late?.(value);
          else resolve(value);
        } catch (error) {
          reject(error);
        } finally {
          lane.abandoned = false;
          signal?.removeEventListener('abort', onAbort);
        }
      },
      giveUp: () => give('attachment_inbox_not_responding'),
    });
    void drain(lane);
  });
}

/** 받는 폴더의 핸들을 닫는다. 읽기가 멈춘 핸들의 close 는 그 읽기가 돌아와야 끝나므로 기다리지 않는다 */
export function closeInboxHandle(handle: Closable): void {
  closeOn(inboxLane, handle);
}

/** 내려받기가 연 복사본의 핸들을 닫는다. 기다리지 않는 까닭은 closeInboxHandle 과 같다 */
export function closeStoreHandle(handle: Closable): void {
  closeOn(storeLane, handle);
}

interface Closable {
  close(): Promise<void>;
}

function closeOn(lane: Lane, handle: Closable): void {
  const run = async (): Promise<void> => {
    await handle.close().catch(() => undefined);
  };
  lane.closing.push({ run, giveUp: () => undefined });
  void drain(lane);
}
