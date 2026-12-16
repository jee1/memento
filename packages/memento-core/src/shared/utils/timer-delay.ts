/** setTimeout, setInterval 이 받는 가장 큰 지연(약 24.8일). 넘기면 Node 가 1ms 로 바꾼다 (#2005). */
export const MAX_TIMER_MS = 2_147_483_647;

/** 설정에서 온 지연을 타이머 상한으로 맞춘다. 넘은 값은 label 과 함께 경고한다. */
export function capTimerMs(ms: number, label: string): number {
  if (!(ms > MAX_TIMER_MS)) return ms;
  // eslint-disable-next-line no-console -- 설정을 읽는 중이라 environment.ts 처럼 console 로 알린다
  console.warn(`[memento] ${label}=${ms}ms 는 타이머 상한 ${MAX_TIMER_MS}ms(약 24.8일)를 넘어 상한으로 맞춥니다.`);
  return MAX_TIMER_MS;
}

/** 타이머에 넣는 설정의 하한. 0 이나 음수는 Node 가 1ms 로 바꿔 바쁜 반복이 된다. */
const MIN_TIMER_MS = 1;

/** 설정에서 온 지연을 [MIN_TIMER_MS, MAX_TIMER_MS] 로 맞춘다. 벗어난 값은 label 과 함께 경고한다. */
export function clampTimerMs(ms: number, label: string): number {
  const capped = capTimerMs(ms, label);
  if (capped >= MIN_TIMER_MS) return capped;
  // eslint-disable-next-line no-console -- 설정을 읽는 중이라 environment.ts 처럼 console 로 알린다
  console.warn(`[memento] ${label}=${ms}ms 는 하한 ${MIN_TIMER_MS}ms 보다 작아 하한으로 맞춥니다.`);
  return MIN_TIMER_MS;
}
