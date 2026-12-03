Changed
- 대체 후보 되돌리기(복원)가 사유를 이벤트(`memory_supersede_event`)에 남긴다. 대시보드 「되돌리기」 는 사유를 입력받고(취소할 수 있다), `POST /admin/memory/items/:memory_id/supersede/restore` 는 `reason` 을 앞뒤 공백을 떼어 저장한다. 사유가 없거나 공백뿐이어도 복원은 되고(기존 클라이언트 호환) 응답에 `warnings: ["reason_missing"]` 이 붙는다. 이전에는 대시보드가 고정 문구 `dashboard` 를 보내 오판정 복원과 시험 복원을 가릴 수 없었다. 거절(`dismiss`)은 지금처럼 사유가 필수다 (#1944)
Fixed
- 모델 판정을 부르는 수면 정리(`sleep_consolidation_batch`)도 서버가 뜰 때마다 바로 도는 것을 막는다. 군집 판정기(`CONSOLIDATION_JUDGE=typesafe`)나 요약 모드(`CONSOLIDATION_MODE=summarize`)가 켜져 있고 마지막 성공 실행 뒤 간격(기본 1시간)이 안 지났으면 기동 때 건너뛰고 첫 실행을 (마지막 성공 + 간격) 시각으로 미룬다. 두 설정이 모두 꺼진(link 모드, 판정기 꺼짐) 로컬 계산만 하는 경우와 로컬 임베딩만 쓰는 `embedding_reconciliation` 은 그대로 돈다 (#1944)
Fixed
- 재기동 때 스캔과 수면 정리를 건너뛸지 보는 근거를 「성공으로 기록된 마지막 실행」에서 「실제로 끝난 마지막 실행」으로 바꾼다. 판정이 429 로 밀린 스캔, 모델이 설정되지 않은 스캔, 꺼진 채 수동으로 돌린 스캔, 쌍 판정에 실패가 있던 스캔은 `job_run` 에 성공으로 남아도 근거가 아니다. 수면 정리는 모델 드리프트로 건너뛴 실행과 한도로 군집을 미룬 실행이 근거가 아니다. `job_run` 의 `success` 기록과 대시보드 표시는 바꾸지 않는다 (#1944)
