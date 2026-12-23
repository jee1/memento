/**
 * 파일 상태 확인은 프로세스 전체에서 한 번에 하나만 돌린다 (#1937).
 * 확인들이 한 줄로 이어지고, 지금 도는 확인 하나가 상한을 넘기면 멈춤으로 보고 모두 포기한다.
 * 줄이 밀린 것(앞의 확인이 오래 걸린 것)은 멈춤이 아니다.
 */
import { logger } from '../../../shared/utils/logger.js';

const LIMIT_MS = 500;

/** 줄의 끝. 새 호출은 이 뒤에 붙는다 */
let tail: Promise<unknown> = Promise.resolve();
/** 지금 도는 확인이 상한을 넘겼는지 */
let stalled = false;
/** 기다리는 호출들의 포기 함수 */
const waiting = new Set<() => void>();

/**
 * 확인들을 한 줄로 이어 돌려준다. 지금 도는 확인이 LIMIT_MS 를 넘기면
 * 기다리는 호출은 undefined 를 돌려받고, 멈춤이 끝날 때까지 새 줄에도 서지 않는다.
 */
export function probeInTime<T>(probes: ReadonlyArray<() => Promise<T>>): Promise<T[] | undefined> {
  if (stalled) return Promise.resolve(undefined);
  return new Promise<T[] | undefined>((resolve) => {
    let done = false;
    const deadline = setTimeout(() => giveUp(), LIMIT_MS);
    const finish = (value: T[] | undefined): void => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      waiting.delete(giveUp);
      resolve(value);
    };
    const giveUp = (): void => {
      logger.warn('첨부 위치 조회가 늦어 위치 없이 돌려준다', { limitMs: LIMIT_MS });
      finish(undefined);
    };
    waiting.add(giveUp);

    // 줄 뒤에 이 호출의 일을 붙인다. 앞의 일이 실패해도 끊기지 않게 catch 로 막는다
    tail = tail.then(async () => {
      const results: T[] = [];
      for (const probe of probes) {
        // 포기된 호출의 확인은 돌리지 않는다
        if (done) return;
        // 지금 도는 확인 하나만 상한을 본다. 넘기면 멈춤으로 보고 기다리는 호출을 모두 포기한다
        const probeTimer = setTimeout(() => {
          stalled = true;
          for (const give of [...waiting]) give();
        }, LIMIT_MS);
        probeTimer.unref?.();
        try {
          results.push(await probe());
        } finally {
          clearTimeout(probeTimer);
          stalled = false;
        }
      }
      finish(results);
    }).catch(() => finish(undefined));
  });
}
