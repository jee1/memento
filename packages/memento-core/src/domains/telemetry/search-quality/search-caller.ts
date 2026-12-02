import type { SearchCaller } from '../../../shared/types/search.types.js';

/** 지침 훅이 보낸 recall 과 모델이 직접 부른 호출을 telemetry 에서 가른다 (#1910). */
const SEARCH_CALLERS: readonly SearchCaller[] = ['hook', 'model'];

/** 허용 목록 밖의 값은 버린다. 임의 문자열이 telemetry 에 들어가지 않게 하는 경계다. */
export function parseSearchCaller(raw: unknown): SearchCaller | undefined {
  if (typeof raw !== 'string') return undefined;
  return SEARCH_CALLERS.find((caller) => caller === raw);
}

/** 표시가 없으면 모델이 직접 부른 것으로 센다. */
export function searchCallerExtra(
  tool: 'recall' | 'memory_injection',
  caller: SearchCaller | undefined,
): { caller: SearchCaller; tool: 'recall' | 'memory_injection' } {
  return { caller: caller ?? 'model', tool };
}
