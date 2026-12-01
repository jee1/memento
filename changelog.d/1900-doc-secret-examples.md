Security
- CLI 가이드와 개인 지식 agent 가이드의 예시 secret 을 그대로 쓴 설치는 secret 을 새로 만들어 교체한다. 예시는 `openssl rand -hex 32` 생성 명령으로 바꾸고, CI 가 문서의 JSON `secret` 값과 `MEMENTO_API_KEY`, `MEMENTO_TOKEN_SECRET`, `ADMIN_API_KEY` 대입에 든 32자 이상 고정 값을 막는다 (#1900)
