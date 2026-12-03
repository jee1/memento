Added
- remember 성공 응답에 `related_memories`(`note`, `items` 의 `memory_id`, `type`, `summary`)를 더했다. 저장 전 near-duplicate 검색이 이미 찾은 후보 상위 몇 건을 쓰므로 검색, 임베딩, LLM 호출이 늘지 않고, 후보가 없으면 응답은 그대로다. 삭제하거나 바꾼 필드는 없다(`similarity_warning` 유지). 설정은 `MEMENTO_REMEMBER_RELATED_MAX`(0~10, 기본 3, 0이면 끔)와 `MEMENTO_REMEMBER_RELATED_SUMMARY_CHARS`(20~400, 기본 120)다 (#1920)
