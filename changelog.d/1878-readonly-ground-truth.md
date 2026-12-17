Fixed
- ground truth 생성(`quality:ground-truth:generate`)과 검색 후보 생성(`quality -- benchmark candidates`)이 대상 DB 를 읽기 전용으로 연다.
  마이그레이션을 돌리지 않고, DB 가 없거나 대기 중인 마이그레이션이 있으면 안내하고 끝난다 (#1878)
