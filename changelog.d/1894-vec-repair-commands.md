Fixed
- `db:residue -- cleanup-embeddings --apply` 가 vec0 오류 없이 지운다.
- `db:fix-trigger` 는 없는 트리거를 만들고 vec 표를 `memory_embedding` 기준으로 다시 채운다 (#1894).
  넣을 수 없는 행은 건너뛰고 id 를 알린 뒤 exit 1 이다. `db:residue` 의 조회 모드는 DB 를 고치지 않고, `--apply` 는 대기 중인
  마이그레이션을 먼저 적용한다.
