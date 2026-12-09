Changed
- 망각 정리는 한 번에 `FORGETTING_MAX_SOFT_DELETES_PER_RUN`(기본 100)건까지만 망각 점수가 높은 순으로 소프트 삭제한다.
  working TTL 삭제는 세지 않는다. 남은 후보 수는 `summary.remainingCandidates` 와 `job_run` 상세에 남고 다음 정리가 이어서 지운다.
  `POST /admin/memory/cleanup` 응답에 `remaining_candidates` 가 붙는다 (#2000)
