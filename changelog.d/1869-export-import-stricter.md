Changed
- export/import: 대상 DB 보다 새 버전의 export 는 `--allow-legacy` 가 있어도 거부한다. 버전이 같아도 export 의 컬럼이 대상 표에 없으면 거부한다. 전에는 그 컬럼을 조용히 버렸다. 옛 버전 export 는 전과 같이 `--allow-legacy` 가 있어야 받는다. `@memento/core` 의 `MEMENTO_LATEST_SCHEMA_VERSION` 과 `exportMemoryJsonlSync` 를 지운다 (#1869)
