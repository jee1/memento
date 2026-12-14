Changed
- 라이브러리 내부 정리(배포 서버의 동작은 같다): 메타 메모리 통계 조회는 묶인 호출의 범위를 limit 과
  `total_count` 앞에 걸고, 호출처가 없던 knowledge vault 의 활성 항목 전체 조회는 지운다 (#2038)
