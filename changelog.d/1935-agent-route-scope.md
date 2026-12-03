Security
- 에이전트 API(`/api/v1/agent`)의 라우트마다 읽기, 쓰기 접근을 선언하고 도구와 같은 스코프 규칙으로 검사한다. `tools:read`, `tools:write` 로 나눈 토큰은 라우트가 선언한 스코프가 필요하다. 쓰기 라우트는 읽기 스코프가 없는 토큰에 주입 글을 돌려주지 않고 `injection_withheld: "read_scope"` 를 붙이며 세션 블록은 id 와 상태만 준다. `tools:read` 만 가진 토큰으로 훅을 돌리던 설치는 세션 기록이 거부되니 `tools:write`(주입까지 받으려면 `tools:read` 도) 또는 `tools:invoke` 토큰을 쓴다. `tools:invoke` 토큰과 토큰 없는 연결은 그대로다 (#1935)
