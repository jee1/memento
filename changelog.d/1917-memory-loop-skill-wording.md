Changed
- 플러그인 스킬 `memento-memory-loop` 의 조회 안내를 서버 안내문과 맞춘다. 세션이나 새 작업이 시작되면 `memory_injection` 을 먼저 부르고, 저장 전 `recall` 검색 문장은 갱신할 때 `recall` 결과의 `memory_id` 를 넘기는 문장으로 바꾼다. 서버 동작은 그대로다 (#1917)
