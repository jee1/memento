Fixed
- `reindex-embeddings` 가 벡터 표의 주인 없는 행을 지우고 결과의 `orphanVecRowCount` 에 건수를 낸다. `--dry-run` 은 세기만 한다.
  서버의 maintenance 재색인도 같다. 옛 임베딩 명령을 돌렸던 DB 에서 손으로 SQL 을 칠 필요가 없다. `--only-truncated` 는 지우지 않는다 (#1893)
