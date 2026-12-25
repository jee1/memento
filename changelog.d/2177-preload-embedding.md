Fixed
- HTTP 서버는 요청을 받기 전에 로컬 임베딩 모델을 올려, 재기동 직후 첫 `recall` 이 벡터 결과 없이
  답하지 않게 한다. 대기는 보통 10초까지이고, 모델 파일을 읽는 동안은 더 걸리기도 한다. 그만큼 기동이
  늦어진다. 기동 직후 메모리가 약 450MiB 늘며 `EMBEDDING_PROVIDER` 가 tfidf, openai, gemini 여도 같다.
  메모리 상한이 작은 컨테이너는 전에는 첫 임베딩 때, 이제는 기동 때 부족해진다.
  `MEMENTO_EMBEDDING_WARMUP_ENABLED=false` 로 끈다. 모델 올리기에 실패하면 다음 호출이 다시 시도한다 (#2177)
