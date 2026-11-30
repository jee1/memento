Fixed
- export/import: 지금 DB 에서 만든 `memory:export` 파일을 `memory:import` 가 받는다. 전에는 import 가 손으로 적은 버전 상수 37.0 과 비교해, 2026-07 마이그레이션 038 뒤로 모든 export 를 `Unsupported schema_version` 으로 거부했다. 이제 대상 DB 에 적용된 가장 높은 번호와 숫자로 비교한다. export 와 import 결과에 이 형식이 담지 않는 사용자 데이터 표의 행 수를 적는다(표 이름과 건수만). 전체 복원은 `db:backup` 파일로 한다 (#1869)
