Fixed
- 깨진 JSON 본문에 MCP HTTP 경로는 JSON-RPC Parse error 로, 나머지 REST 경로는 정해진 문구로 답한다. 파서 문구와 보낸 글은 응답과 로그에 싣지 않는다
- WebSocket 응답의 id 는 문자열, 숫자, null 만 쓴다
