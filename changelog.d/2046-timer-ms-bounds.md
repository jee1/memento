Fixed
- 타이머에 쓰는 ms 설정이 하한보다 작으면 경고하고 기본값으로 되돌린다. 하한은 `WAL_CHECKPOINT_RETRY_BACKOFF_MS` 만 0(즉시 재시도는 그대로), `DIAGNOSTICS_INTERVAL_MS`, `SEARCH_REJECTION_GATE_TIMEOUT_MS`, `PROCEDURAL_LLM_EXTRACTOR_TIMEOUT_MS` 는 1 이다. `ops-report` 의 `--timeout-ms` 는 타이머 상한(2147483647)을 넘으면 거부한다 (#2046)
  - 업데이트 주의: `SEARCH_REJECTION_GATE_TIMEOUT_MS=0` 이나 `PROCEDURAL_LLM_EXTRACTOR_TIMEOUT_MS=0` 으로 두었던 설치는 이전에 호출이 즉시 끊겨 사실상 꺼져 있었다. 이제 기본값(1500, 10000)으로 실제 호출이 나가 비용이 생긴다. 끄려면 `SEARCH_REJECTION_GATE=off`, `PROCEDURAL_EXTRACTION_STRATEGY=rule_only` 를 쓴다.
