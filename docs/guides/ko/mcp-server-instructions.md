# MCP serverUseInstructions 가이드

MCP 클라이언트(예: Cursor)가 서버를 초기화할 때, 서버는 `InitializeResult`에 `instructions` 필드를 포함해 응답할 수 있습니다. 이 필드에 담긴 문자열이 바로 **serverUseInstructions**로, AI가 "이 MCP를 어떻게 사용해야 하는지"를 미리 알 수 있도록 하는 사용 설명서 역할을 합니다.

## serverUseInstructions란

MCP 프로토콜 명세에서 `InitializeResult.instructions`는 선택(optional) 문자열 필드입니다. 클라이언트가 이 값을 받으면 시스템 프롬프트나 컨텍스트에 포함해 AI에게 해당 서버의 사용법을 안내할 수 있습니다.

이 필드가 있는 서버와 없는 서버를 비교하면 차이가 명확합니다. `instructions`가 있으면 AI는 초기화 시점에 사용법 설명을 받기 때문에 도구 목록의 description만 보고 추론하는 것보다 훨씬 정확하게 서버를 활용합니다. 반대로 없으면 AI는 각 도구의 설명과 스키마만 보고 사용 패턴을 스스로 유추해야 합니다.

## Memento에서 구현된 방식

문구는 `packages/memento-server/src/server/mcp-instructions.ts` 의 `MEMENTO_SERVER_INSTRUCTIONS` 하나입니다. 세 접속 경로가 같은 값을 보냅니다.

| 접속 경로 | 보내는 곳 |
|---|---|
| stdio | `InitializeResult`(옛 방식), `server/discover`(2026-07-28) |
| HTTP `/mcp`, 옛 방식 | `initialize` 응답 |
| HTTP `/mcp`, 2026-07-28 | `server/discover` 응답 |

내용은 세션 시작과 새 일 전에 `memory_injection`(인사와 일반 질문은 건너뜀), 작업 뒤 `remember`, 쓴 기억에 `feedback`, 저장 형식의 핵심입니다. 1,000자 상한을 시험이 지킵니다. `README.md` 와 `README.ko.md` 의 붙여 넣기 블록도 같은 글이어야 하며 시험이 대조합니다.

## 사용법 스킬 (Skills over MCP, #1909)

안내문은 모든 세션에 늘 들어가므로 짧게 둡니다. 더 자세한 사용법은 MCP Skills 확장(`io.modelcontextprotocol/skills`, SEP-2640)으로 스킬 하나에 담아 내보냅니다.

- 스킬: `skill://memento-usage/SKILL.md`. 세션이 시작될 때와 새 일을 받을 때 `memory_injection` 을, 특정 기억이 필요할 때 `recall` 을 부르라는 것, 질의를 어떻게 쓰는지, 일이 끝나면 무엇을 `remember` 로 남기는지를 담습니다. 글과 manifest(sha256, 크기)는 `packages/memento-server/src/server/mcp-skills.ts` 한 곳에서 만들어 stdio 와 HTTP 가 같은 바이트를 냅니다.
- 선언: `initialize`(옛 방식)와 `server/discover`(2026-07-28) 결과의 `capabilities.extensions["io.modelcontextprotocol/skills"]` 에 `{}` 를 둡니다. 선택 기능 `directoryRead` 는 선언하지 않습니다.
- 메서드: `skills/list`, `skills/get`, `resources/read`(`skill://` 주소). 없는 스킬이나 파일, `skills/list` 의 cursor(페이지가 하나뿐이다)는 -32602 를 돌려줍니다.
- `resources/list` 에는 스킬을 넣지 않습니다. 스킬은 `skills/list` 로 찾으며, 확장을 모르는 클라이언트가 보는 목록은 바뀌지 않습니다. `memory://` 리소스 동작도 그대로입니다.
- stdio 서버를 `MEMENTO_MCP_ERA=legacy` 로 띄우면 옛 SDK v1 `Server` 경로를 타고, 이 경로는 확장을 선언하지 않습니다. 문제가 생겼을 때 되돌아가는 자리로 그대로 둡니다. HTTP `/mcp` 는 이 값과 관계없이 확장을 선언합니다.
- 내용과 manifest 는 릴리스 때만 바뀌므로 `skills/list`, `skills/get`, 스킬 파일 `resources/read` 모두 캐시 힌트 `ttlMs` 300000, `cacheScope` `public` 을 싣습니다.
- 받는 클라이언트(확장 구현 목록 기준): Claude 앱, Claude Code 2.1.331 이상(`/<서버>:<스킬>` 로 실행, 판마다 승인), VS Code GitHub Copilot 1.147 이상. 공개 베타입니다.
- Claude Code 에서 스킬이 안 보일 때(2026-12-03 2.1.334 로 확인):
  - `claude -p`(headless), 클라우드 세션, Agent SDK 는 MCP 스킬을 받지 않습니다. 이때는 `skills/list` 요청 자체가 없습니다. 대화형 세션에서 봐야 합니다.
  - Claude Code 는 2026-07-28 판으로 연결된 서버에만 `skills/list` 를 보냅니다. stdio 서버가 약 3초 안에 `server/discover` 에 답하지 못하면 옛 판(2025-11-25)으로 연결하고 스킬을 건너뜁니다. 그래서 `npx` 로 띄우는 첫 기동처럼 느린 경우에는 스킬이 빠지기도 합니다. Claude Code 문서는 이때 `npx` 대신 설치한 프로그램을 직접 실행하라고 권합니다.
  - 확인: `claude --debug mcp` 로 대화형 세션을 열고 `~/.claude/debug/` 의 최신 로그에서 `Found 1 skill via skills/list` 를 찾습니다. 옛 판으로 연결됐으면 같은 서버 줄에 `skills/list not sent` 가 남습니다.
  - 그 밖의 조건(지원 모델, 로그인 방식, 조직 설정)은 Claude Code 문서의 「Use skills from MCP servers」 절을 봅니다.
- 확장을 모르는 클라이언트가 받는 안내문 바이트, `tools/list` 의 이름과 설명, 연결 응답(확장 키 제외)은 `routes/mcp/skills-invariance.spec.ts` 가 고정합니다.

## 다른 MCP 서버에 적용하는 방법

Node.js `@modelcontextprotocol/sdk` 기반 서버라면 `Server` 생성 시 옵션 객체에 `instructions` 필드를 추가하는 것만으로 충분합니다. 다른 언어나 SDK를 직접 구현하는 경우에는 `initialize` 요청에 대한 응답 객체에 `instructions: string` 필드를 넣어 반환하면 됩니다.

## 클라이언트의 동작 (2026-11-28 문서 확인)

`instructions` 를 모델에 넣을지는 클라이언트가 정합니다. Claude Code 문서와 Gemini CLI 소스는 넣는다고 하고, Codex 문서는 읽는다고 적습니다(앞 512자 권장). Cursor 문서에는 설명이 없습니다. 넣지 않는 클라이언트에는 README 의 블록을 프로젝트 지침에 붙여 넣으세요.

## 참고 자료

- MCP 프로토콜 명세: https://modelcontextprotocol.io/specification/ (InitializeResult의 `instructions` 필드)
- Server Instructions 소개: https://modelcontextprotocol.info/tags/server-instructions/
- Cursor MCP 설정: `~/.cursor/mcp.json` 또는 프로젝트 `.cursor/mcp.json` (Settings → Tools & MCP)
- 붙여 넣기 블록: 저장소 루트 [README.ko.md](../../../README.ko.md)
