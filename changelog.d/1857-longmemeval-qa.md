Added
- 문서: LongMemEval-S 500문항 정답률을 README 와 `docs/guides/ko/longmemeval-s-validation.md` 에 적는다. 검색 상위 10개 세션 전체를 문맥으로 넣으면 88.0%, 벤치마크 주입 예산 4,096 토큰이면 24.0%다. 답 생성과 판정은 `claude-haiku-5-5`, 판정은 공식 프롬프트다. 측정 도구 `scripts/longmemeval-qa.ts` 를 더한다 (#1857)
