Fixed
- Docker 이미지 안에서 `npm run db:check-migration`, `reindex-embeddings`, `telemetry`, `ops-report` 가 돈다. 네 명령은 빌드된 진입점을 부르고, 빌드하지 않은 저장소에서는 먼저 빌드하라고 알린다. `db:check-migration` 과 `reindex-embeddings` 에 `--help` 를 더했다 (#2091, #2105)
