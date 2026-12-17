Fixed
- `db:residue`, `db:vacuum`, `db:backup`, `db:pre-docker-deploy`, `quality:agent-integration:release-gate` 도 현재 폴더의 `.env` 에 있는 `DB_PATH` 를 읽는다. 환경 변수가 있으면 환경 변수를 쓴다.
  `.env` 의 `DB_PATH` 가 기본값과 다르면 여는 DB 가 전과 달라진다. 쓰기 모드는 여는 DB 경로를 stderr 에 낸다 (#2093)
