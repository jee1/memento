Changed
- 대체 후보 되돌리기(복원)가 사유를 이벤트(`memory_supersede_event`)에 남긴다. 대시보드 「되돌리기」 는 사유를 입력받고(취소할 수 있다), `POST /admin/memory/items/:memory_id/supersede/restore` 는 `reason` 을 앞뒤 공백을 떼어 저장한다. 사유가 없거나 공백뿐이어도 복원은 되고(기존 클라이언트 호환) 응답에 `warnings: ["reason_missing"]` 이 붙는다. 이전에는 대시보드가 고정 문구 `dashboard` 를 보내 오판정 복원과 시험 복원을 가릴 수 없었다. 거절(`dismiss`)은 지금처럼 사유가 필수다 (#1944)
