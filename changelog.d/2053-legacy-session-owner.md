Changed
- `MEMENTO_PROJECT_SCOPE_ENABLED` 를 켠 설치에서 project 에만 묶인 API 토큰은 업그레이드 전에 owner 를 주고 시작한 세션에 더 쓰지 못하고 409 를 받는다.
  그 세션은 DELETE 로 닫고 새로 시작한다. 읽기와 DELETE 는 그대로다 (#2053)
