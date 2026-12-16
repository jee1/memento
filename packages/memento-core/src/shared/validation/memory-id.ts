// 도구 스키마에 일곱 번 실려 core 도구 정의의 글자 수 상한에 걸리므로 짧게 적는다
export const MEMORY_ID_BODY = 'mem_[\\w-]{1,220}';
export const MEMORY_ID_PATTERN = `^${MEMORY_ID_BODY}$`;

/** 에이전트 세션 요약과 승격 서비스가 만드는 접두 없는 UUID 까지 받는다 */
export const ANY_MEMORY_ID_PATTERN = `^(?:${MEMORY_ID_BODY}|[\\da-f]{8}(?:-[\\da-f]{4}){3}-[\\da-f]{12})$`;
