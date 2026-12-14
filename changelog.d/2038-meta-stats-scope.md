Fixed
- `get_meta_memory_stats` 가 토큰에 묶인 호출에서 owner, project, 삭제 조건을 limit 과
  `total_count` 앞에 건다. 호출처가 없던 knowledge vault 의 활성 항목 전체 조회도 지운다 (#2038)
