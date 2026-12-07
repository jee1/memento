Fixed
- 빈 DB 를 두 프로세스가 거의 동시에 처음 초기화할 때 한쪽이 `duplicate column name: origin_source` 로 기동에 실패하던 문제를 고친다. 새 DB 의 `schema.sql` 적용과 마이그레이션 기준선 기록을 한 쓰기 잠금 안에서 한다 (#1976)
