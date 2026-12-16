Changed
- agent 와 project 를 함께 묶은 API 토큰은 자동 세션 주입(세션 시작, pre-compact)에서 자기 agent 의 기억만 받는다. 같은 project 의 다른 agent 가 남긴 `team`, `public` 기억과 owner 가 없는 기억(project 에만 묶인 토큰이 쓴 기억 등)은 더 이상 자동으로 주입되지 않는다. 저장된 기억은 지우지 않고, `recall` 과 `memory_injection` 결과는 그대로다. project 에만 묶인 토큰과 묶이지 않은 토큰은 바뀌지 않는다 (#2074)
