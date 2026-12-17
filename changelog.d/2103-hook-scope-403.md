Fixed
- Claude Code, Codex 훅이 권한 부족(403)을 `SERVER_UNAVAILABLE` 로 적던 문제를 고친다. 401, 403 은 `AUTH_FAILED` 로 적고 stderr 에 원인을 안내한다.
  지침 recall 이 403 을 받아도 같은 안내를 낸다(Cursor 포함) (#2103)
- Memento 형식이 아닌 401, 403(다른 프로그램, 프록시)은 토큰 안내 대신 서버와 port 를 확인하라고 안내한다. 훅과 `memento status`, `demo`, `doctor` 는 이 경우를 `SERVER_UNAVAILABLE` 로 적는다 (#2103)
