Added
- docker 설치에서도 소리 첨부를 받아쓴다. 받아쓰기 사이드카 예시(`docs/examples/stt/` 의 `stt_sidecar.py`, `Dockerfile`)와 따로 켜는 compose 예시 `docker-compose.stt.example.yml` 을 더하고, `MEMENTO_STT_COMMAND` 로 쓰는 클라이언트 `scripts/stt-http-client.mjs` 를 꾸러미에 넣는다(새 의존 없음). 사이드카는 호스트 포트 없이 internal 망에만 붙고 `mem_limit` 7g 다. 기본 compose, Dockerfile, 받아쓰기를 켜지 않은 설치의 동작은 그대로다 (#1937)
