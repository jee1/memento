Fixed
- 2.3.15 이하가 처음 DB 를 만들다 표만 남기고 마이그레이션 기록을 못 쓴 DB 가 기동할 때마다 `duplicate column name: origin_source` 로 실패하던 문제를 고친다. 그 DB 가 비었으면 `backups` 폴더에 백업한 뒤 새 DB 로 다시 만든다. 행이 있으면 손대지 않고 무엇을 하라는지 오류로 알린다 (#1986)
