/** setTimeout, setInterval 이 받는 가장 큰 지연(약 24.8일). 넘기면 Node 가 1ms 로 바꾼다 (#2005). */
export const MAX_TIMER_MS = 2_147_483_647;

/** 설정에서 온 지연을 타이머 상한으로 맞춘다. 넘은 값은 label 과 함께 경고한다. */
export function capTimerMs(ms: number, label: string): number {
  // 유한하지 않은 값은 그대로 두고 설정 검증이 거부하게 한다
  if (!Number.isFinite(ms) || ms <= MAX_TIMER_MS) return ms;
  // eslint-disable-next-line no-console -- 설정을 읽는 중이라 environment.ts 처럼 console 로 알린다
  console.warn(`[memento] ${label}=${ms}ms 는 타이머 상한 ${MAX_TIMER_MS}ms(약 24.8일)를 넘어 상한으로 맞춥니다.`);
  return MAX_TIMER_MS;
}
