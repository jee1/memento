Fixed
- 마이그레이션: 마이그레이션 로그를 열린 DB 옆 `logs/` 에 쓴다. 전에는 설정의 기본 DB(`DB_PATH`, 없으면 `~/.memento/memory.db`) 옆에 써서, 다른 경로의 DB 를 다룰 때 그 DB 와 무관한 폴더에 로그가 쌓였다. 로그 헤더의 DB 경로도 마이그레이션한 DB 를 적는다. 파일이 없는 `:memory:` DB 는 백업 폴더와 로그 파일을 만들지 않는다 (#1866)
- 시험: 시험이 개발자의 `~/.memento` 와 셸의 `DB_PATH` 가 가리키는 DB 를 건드리지 않는다. 실행마다 임시 HOME 을 쓰고, 셸에서 물려받은 데이터 경로 env(`DB_PATH`, `MEMENTO_BACKUP_DIR` 등)를 지운다. nightly 가 넘기는 `MEMENTO_BENCHMARK_DB_PATH` 는 남긴다 (#1866)
