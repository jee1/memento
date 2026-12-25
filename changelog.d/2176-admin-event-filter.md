Fixed
- 관리자 이벤트 조회(`/admin/telemetry/events`)가 `event_type` 이 `agent.*` 나 `memory.injection.item_filtered` 일 때
  거르지 않고 전부 돌려주던 문제를 고친다 (#2176)
