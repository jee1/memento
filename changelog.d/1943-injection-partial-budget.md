Fixed
- `memory_injection` 의 부분 대체 표시가 `token_budget` 을 넘을 수 있던 것을 고쳤다. 본문 항목 머리와 서버 표시 경계 전체까지 합쳐 예산을 넘으면 본문 항목을 뒤에서부터 빼서 `token_estimate` 가 `token_budget` 을 넘지 않게 하고, 빠진 항목의 표시 줄도 함께 뺀다 (#1943)
