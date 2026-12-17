Fixed

- FTS 검색이 실패하거나 FTS 표를 못 써 LIKE 로 찾을 때, 마이그레이션 006 이 끝난 DB 도 reflection_notes 를 함께 찾는다. 예전에는 006 상태가 completed 이면 LIKE 길에서 reflection_notes 를 빼 그 칸에만 있는 낱말을 놓쳤다. 006 이 돌지 않은 새 DB 에서 검색마다 남던 reflection_notes 폴백 경고도 없앴다. FTS 가 정상일 때의 검색 결과와 순위는 그대로다. 환경 변수 `MEMENTO_FTS5_FALLBACK_ENABLED` 는 더 쓰이지 않는다. 남아 있어도 해가 없다 (#2090)
