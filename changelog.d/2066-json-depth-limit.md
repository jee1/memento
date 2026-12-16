Changed
- HTTP 본문(`/mcp`, `/messages`, `/tools`, `/api/v1/agent` 등), WebSocket 메시지, JSON 을 글로 받는 도구 인자(`steps`, `trigger_conditions`, `reflection_notes`, stdio 포함)의 JSON 은 64겹까지 중첩할 수 있다. 넘으면 HTTP `400`(에이전트 API 는 `INVALID_PAYLOAD`), WebSocket JSON-RPC `-32600`, 도구 호출 `-32602` 로 답하고 처리하지 않는다. transcript 가져오기는 줄마다 같은 상한을 본다 (#2066)
- WebSocket 메시지는 HTTP 본문과 같이 1MB 까지 받는다 (#2066)
