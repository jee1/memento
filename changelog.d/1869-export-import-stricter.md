Changed
- export/import: 대상 DB 보다 새 버전의 export 는 `--allow-legacy` 가 있어도 거부한다. export 에 대상 표에 없는 컬럼이 있으면 거부한다. 전에는 그 컬럼을 조용히 버렸다. 옛 버전 export 는 `--allow-legacy` 가 있어야 받고, 그 기억이 아직 없는 DB 에만 넣는다(같은 id 가 하나라도 있으면 거부, 전에는 받았다). 그때 마이그레이션 050, 051 이 지운 컬럼 8개는 버리고 결과의 `dropped_columns` 에 적는다(1.x export 도 들어온다). `@memento/core` 의 `MEMENTO_LATEST_SCHEMA_VERSION` 과 `exportMemoryJsonlSync` 를 지운다 (#1869)
