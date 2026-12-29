Fixed
- 손상된 DB 를 `scripts/restore-memory-db-from-corrupt.mjs` 로 살릴 때 기억은 못 옮기고 첨부 행만 옮기면 정리가 보관한 복사본을
  지우던 문제를 고친다. 첨부 행은 옮겨진 기억의 것만 옮기고, 뺀 수를 `skipped_missing_memory` 로 알린다.
  `--only-tables memory_item` 으로 합치거나 첨부 행을 옮기지 못하면 기억이 없어진 첨부 행도 빼고 `removed_missing_memory` 로 알린다 (#1937)
