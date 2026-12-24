/**
 * 첨부를 붙인 remember, 기동 검사, 복사본 정리가 받는 폴더에 하는 파일 일을 프로세스 전체에서 한 번에 하나만 돌린다 (#2149, #2153).
 * 멈춘 마운트의 파일 일은 취소되지 않고 스레드를 잡는다. 여기서 잡히는 스레드는 하나를 넘지 않는다.
 * 위치 조회의 줄(attachment-probe-lane.ts)과 따로 둔다. 합치면 느린 읽기 하나가 위치 조회의 500ms 를 다 쓴다.
 */
import { logger } from '../../../shared/utils/logger.js';
import { AttachmentError, type AttachmentErrorCode } from './attachment-errors.js';

/** 파일 일 하나가 이 시간 안에 돌아오지 않으면 폴더가 멈춘 것으로 본다. 줄에서 기다린 시간은 세지 않는다. 값의 근거는 spec 682 의 4.3 */
const STALL_MS = 10_000;

/** 파일 일 하나를 돌리는 법. late 는 포기한 뒤에 돌아온 값을 치운다 */
export type FileStep = <T>(op: () => Promise<T>, late?: (value: NoInfer<T>) => void) => Promise<T>;

interface Step {
  run: () => Promise<void>;
  giveUp: () => void;
}

const waiting: Step[] = [];
/** 닫기는 포기하지 않는다. 멈춘 동안 쌓였다가 폴더가 돌아오면 먼저 돈다 */
const closing: Step[] = [];
let busy = false;
let stalled = false;

async function runOne(step: Step): Promise<void> {
  let settled = false;
  const timer = setTimeout(() => {
    // 이벤트 루프가 막혔다 풀리면 이미 끝난 일보다 타이머가 먼저 온다. 끝난 일을 받을 차례를 한 번 준 뒤 판정한다
    setImmediate(() => {
      if (settled) return;
      stalled = true;
      logger.warn('첨부 받는 폴더가 응답하지 않아 기다리던 파일 일을 포기한다', { limitMs: STALL_MS });
      for (const given of [step, ...waiting.splice(0)]) given.giveUp();
    });
  }, STALL_MS);
  await step.run();
  settled = true;
  stalled = false;
  clearTimeout(timer);
}

async function drain(): Promise<void> {
  if (busy) return;
  busy = true;
  for (let next = closing.shift() ?? waiting.shift(); next; next = closing.shift() ?? waiting.shift()) await runOne(next);
  busy = false;
}

/**
 * 줄에 서서 파일 일 하나를 돌린다. 폴더가 멈췄으면 attachment_inbox_not_responding 이고, 멈춘 동안의 새 일은 파일에 닿지 않고 바로 거절한다.
 * 호출 전체 상한(signal)이 지나면 기다리던 차례나 도는 일을 두고 바로 attachment_conversion_timeout 으로 끝낸다
 */
export function inboxStep<T>(op: () => Promise<T>, late?: (value: NoInfer<T>) => void, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) return Promise.reject(new AttachmentError('attachment_conversion_timeout'));
  if (stalled) return Promise.reject(new AttachmentError('attachment_inbox_not_responding'));
  return new Promise((resolve, reject) => {
    let given = false;
    const give = (code: AttachmentErrorCode): void => {
      given = true;
      signal?.removeEventListener('abort', onAbort);
      reject(new AttachmentError(code));
    };
    const onAbort = (): void => give('attachment_conversion_timeout');
    signal?.addEventListener('abort', onAbort);
    waiting.push({
      run: async () => {
        if (given) return;
        try {
          const value = await op();
          if (given) late?.(value);
          else resolve(value);
        } catch (error) {
          reject(error);
        } finally {
          signal?.removeEventListener('abort', onAbort);
        }
      },
      giveUp: () => give('attachment_inbox_not_responding'),
    });
    void drain();
  });
}

/** 받는 폴더의 핸들을 닫는다. 읽기가 멈춘 핸들의 close 는 그 읽기가 돌아와야 끝나므로 기다리지 않는다 */
export function closeInboxHandle(handle: { close(): Promise<void> }): void {
  const run = async (): Promise<void> => {
    await handle.close().catch(() => undefined);
  };
  closing.push({ run, giveUp: () => undefined });
  void drain();
}
