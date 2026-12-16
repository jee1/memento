// 문자 클래스 안의 \w 는 도구 스키마를 문법으로 바꾸는 일부 클라이언트가 지원하지 않는다
export const MEMORY_ID_BODY = 'mem_[A-Za-z0-9_-]{1,220}';
export const MEMORY_ID_PATTERN = `^${MEMORY_ID_BODY}$`;

/** 에이전트 세션 요약과 승격 서비스가 만드는 접두 없는 UUID 까지 받는다 */
export const ANY_MEMORY_ID_PATTERN = `^(?:${MEMORY_ID_BODY}|[\\da-f]{8}(?:-[\\da-f]{4}){3}-[\\da-f]{12})$`;
