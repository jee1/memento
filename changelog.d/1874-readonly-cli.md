Fixed
- `telemetry`, `memory:export` 등 조회 명령과 `reindex-embeddings --dry-run` 이 DB 를 읽기 전용으로 연다. 마이그레이션이나 새 DB
  생성을 하지 않고, 스키마가 낡았으면 안내 후 종료한다 (#1874)
