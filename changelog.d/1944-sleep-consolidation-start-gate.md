Fixed
- 모델 판정을 부르는 수면 정리(`sleep_consolidation_batch`)도 서버가 뜰 때마다 바로 도는 것을 막는다. 군집 판정기(`CONSOLIDATION_JUDGE=typesafe`)나 요약 모드(`CONSOLIDATION_MODE=summarize`)가 켜져 있고 마지막 성공 실행 뒤 간격(기본 1시간)이 안 지났으면 기동 때 건너뛰고 첫 실행을 (마지막 성공 + 간격) 시각으로 미룬다. 두 설정이 모두 꺼진(link 모드, 판정기 꺼짐) 로컬 계산만 하는 경우와 로컬 임베딩만 쓰는 `embedding_reconciliation` 은 그대로 돈다 (#1944)
