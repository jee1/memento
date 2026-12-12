Changed
- agent 에 묶인 API 토큰의 core, vault 기억은 그 agent 칸에 저장하고 거기서 읽는다. 묶이지 않은 토큰과 stdio 는 지금처럼 운영자 기본 칸 `default` 를 쓴다
- 토큰 범위 밖이라 거절하는 앵커 설정과 core, vault 저장은 -32003(REST 403)으로 답한다. 토큰 범위 거절 문구 앞에 붙던 `MCP error -32003:` 은 뗀다
