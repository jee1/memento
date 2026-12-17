Changed
- CLI 와 훅(`recall`, `remember`, `status`, `demo`, `hook` 등)이 `MEMENTO_API_KEY` 가 없을 때 `ADMIN_API_KEY` 를 대신 보내지 않는다.
  `ADMIN_API_KEY` 와 같은 값을 `MEMENTO_API_TOKENS` 의 secret 으로 쓰던 설치는 그 값을 `MEMENTO_API_KEY` 에도 넣어야 한다.
  `ops report` 의 대시보드 로그인은 그대로 `ADMIN_API_KEY` 를 쓴다 (#1901)
