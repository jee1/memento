import { JSON_TEXT_KEYS } from './unicode-nfc.js';

/**
 * 받는 JSON 값의 중첩 깊이 상한. HTTP 본문, WebSocket 메시지, 도구 인자가 같은 값을 쓴다.
 * 도구 인자는 JSON-RPC 봉투까지 5겹, 기록된 에이전트 대화 한 줄은 20겹 안팎이라 그 세 배를 둔다.
 */
export const MAX_JSON_DEPTH = 64;

export const JSON_DEPTH_MESSAGE = `JSON nesting is deeper than ${MAX_JSON_DEPTH} levels`;

/** object 와 array 의 중첩이 max 겹을 넘는지. 재귀 없이 훑고 넘는 순간 멈춘다. */
export function exceedsJsonDepth(value: unknown, max = MAX_JSON_DEPTH): boolean {
  const pending: Array<[unknown, number]> = [[value, 1]];
  while (pending.length > 0) {
    const [current, depth] = pending.pop()!;
    if (current === null || typeof current !== 'object') continue;
    if (depth > max) return true;
    for (const child of Array.isArray(current) ? current : Object.values(current)) {
      if (child !== null && typeof child === 'object') pending.push([child, depth + 1]);
    }
  }
  return false;
}

/** JSON 글로 온 도구 인자(JSON_TEXT_KEYS)의 값이 상한보다 깊은지. 파싱되지 않는 글은 각 도구의 검증에 맡긴다. */
export function jsonTextArgsExceedJsonDepth(params: unknown): boolean {
  if (params === null || typeof params !== 'object' || Array.isArray(params)) return false;
  const record = params as Record<string, unknown>;
  return [...JSON_TEXT_KEYS].some((key) => {
    const text = record[key];
    if (typeof text !== 'string') return false;
    try {
      return exceedsJsonDepth(JSON.parse(text));
    } catch {
      return false;
    }
  });
}
