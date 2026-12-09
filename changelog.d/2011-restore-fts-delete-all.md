Fixed
- `scripts/restore-memory-db-from-corrupt.mjs` 는 FTS 색인을 `delete-all` 로 비우고 정규화한 값으로 다시 넣는다. `reflection_notes` 가 있는 기억이 있어도 복구가 끝까지 간다 (#2011)
