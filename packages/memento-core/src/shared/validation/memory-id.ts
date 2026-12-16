// 문자 클래스 안의 \w 는 도구 스키마를 문법으로 바꾸는 일부 클라이언트가 지원하지 않는다
// 에이전트 세션 요약과 승격 서비스는 접두 없는 UUID 로 기억을 만든다
// 일부 스키마 변환기는 `(?` 를 읽지 못해 도구 인자 스키마 전체를 버린다
export const MEMORY_ID_BODY = '(mem_[A-Za-z0-9_\\-]{1,220}|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})';
export const MEMORY_ID_PATTERN = `^${MEMORY_ID_BODY}$`;
