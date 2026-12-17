Fixed
- `db:check-trigger`, `db:fix-trigger`, `db:residue`, `db:vacuum`, `db:record-old-schema-baseline` 이 빌드된 진입점을 불러 Docker 이미지 안에서도 돈다. 저장소에서는 먼저 `npm run build` 가 필요하다. `db:check-trigger`, `db:vacuum` 에 `--help` 를 더했다. 전에는 `db:vacuum -- --help` 도 VACUUM 을 돌렸다 (#2091).
