Added
- MCP: 서버가 Skills 확장(`io.modelcontextprotocol/skills`)으로 사용법 스킬 `skill://memento-usage/SKILL.md` 를 내보낸다. stdio 와 HTTP 모두 `skills/list`, `skills/get`, `resources/read` 를 받는다. 확장을 모르는 클라이언트가 받는 안내문, 도구 목록, 연결 응답은 그대로다. stdio 를 `MEMENTO_MCP_ERA=legacy` 로 띄우면 확장을 선언하지 않는다 (#1909)
