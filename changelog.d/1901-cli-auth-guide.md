Fixed
- CLI 의 인증 실패 안내를 「키 없음」, 「키가 `MEMENTO_API_TOKENS` 에 없음」, 「토큰 권한 부족(scopes, agent_id, project_id 바인딩)」으로
  나눈다. agent 에 묶은 토큰의 `memento status`, `demo` 가 키가 틀렸다고 안내하던 문제를 고친다. 훅도 401 을 받으면 stderr 에 원인을 적고,
  서버가 준 글은 출력 전에 정리한다 (#1901)
