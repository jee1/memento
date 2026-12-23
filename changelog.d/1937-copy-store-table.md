Added
- 첨부 복사본 보관의 바탕을 넣는다: 표 `memory_attachment` 와 `attachment_store_id`(마이그레이션 082), 보관 폴더와 그 아래 DB 마다의 하위 폴더, 하위 폴더의 주인 표지, 기억이 지워지면 복사본을 지우는 정리(기동 때, 10분마다, `wipe_memory` 직후). 기본은 꺼짐이고 `MEMENTO_ATTACHMENT_STORE_MAX_BYTES` 와 `MEMENTO_ATTACHMENT_STORE_DIR` 로 정한다. 켜도 아직 `remember` 가 복사본을 만들지 않는다. 받는 폴더의 원본은 지우거나 옮기지 않는다 (#1937)
