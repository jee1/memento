# 다중 에이전트 사용 가이드

## 왜 에이전트 소유권이 필요한가

하나의 Memento 인스턴스를 여러 AI 에이전트가 공유하면, 각 에이전트가 서로의 기억을 오염시키거나 다른 에이전트의 기억을 자신의 컨텍스트로 혼동할 위험이 생깁니다. 코드 리뷰 에이전트, 문서 작성 에이전트, 배포 에이전트가 같은 DB를 사용한다면 각자의 작업 맥락이 섞이지 않아야 합니다.

Memento는 이를 위해 `owner_id` 필드를 지원합니다. 기억을 저장할 때 소유 에이전트를 명시하고, 조회할 때 해당 에이전트의 기억만 필터링할 수 있습니다.

## owner_id 개념

`owner_id`는 각 기억 항목에 붙는 소유자 식별자입니다. 두 가지 상태가 가능합니다.

`NULL`은 소유자 미지정 상태입니다. 단일 에이전트 환경이나, 기존 코드에서 owner_id를 지정하지 않고 저장한 기억들이 이 상태입니다. 레거시 데이터는 모두 NULL입니다.

문자열 값은 특정 에이전트의 소유를 나타냅니다. `"agent-a"`, `"code-reviewer"`, `"user-1234"` 같은 형식으로 자유롭게 지정할 수 있습니다.

## 저장 시 소유권 지정 (remember / remember_procedure)

`remember` 또는 `remember_procedure` 도구 호출 시 `owner_id`를 파라미터로 전달하면 그 값이 기억에 저장됩니다.

```json
{
  "content": "이 프로젝트는 TypeScript 엄격 모드를 사용한다",
  "type": "semantic",
  "owner_id": "code-reviewer"
}
```

파라미터에 `owner_id`를 넣지 않더라도, MCP/HTTP 레이어에서 `ToolContext.agentId`에 에이전트 식별자가 설정되어 있으면 그 값이 자동으로 사용됩니다. 두 값 모두 없으면 `owner_id`는 NULL로 저장됩니다.

## 조회 시 필터링 (recall)

`recall` 도구의 `owner_id` 파라미터에 값을 지정하면, 해당 소유자의 기억만 반환됩니다. 배열로 여러 소유자를 동시에 지정할 수도 있습니다.

```json
{
  "query": "TypeScript 설정",
  "owner_id": "code-reviewer"
}
```

```json
{
  "query": "배포 절차",
  "owner_id": ["deploy-agent", "devops-agent"]
}
```

`owner_id`를 지정하지 않으면 MCP와 레거시 경로는 소유자 구분 없이 전체 검색합니다. **HTTP `/tools/recall`, `/tools/memory_injection`, `/tools/export`만** owner-scope 미들웨어가 적용되며, 기본값 `MEMENTO_OWNER_SCOPE_MODE=strict`에서는 `owner_id`가 없을 때 요청 헤더나 환경 변수에서 읽은 에이전트 ID로 자동 필터됩니다. MCP는 파라미터 `owner_id`로만 격리합니다.

조회 결과에는 각 기억 항목의 `owner_id`가 포함됩니다(`include_metadata: true` 설정 시).

## HTTP owner scope (strict / warn / off)

HTTP programmatic API(`/tools/*`)는 다중 에이전트 환경에서 타 에이전트 기억 유출을 막기 위해 owner scope를 적용할 수 있습니다. 이 미들웨어는 **HTTP `/tools`에만** 적용됩니다(관련 설계: GitHub [#664](https://github.com/jee1/memento/issues/664)).

| 환경 변수 | 값 | 동작 |
|-----------|-----|------|
| `MEMENTO_OWNER_SCOPE_MODE` | `strict` (기본) | `recall` / `memory_injection` / `export`에 `owner_id`가 없고 에이전트 ID(`X-Memento-Agent-Id` 또는 `MEMENTO_HTTP_DEFAULT_AGENT_ID`)가 있으면 그 값으로 `owner_id`를 자동 주입. **식별자가 없으면 400** |
| | `warn` | 에이전트 ID가 있으면 `strict`와 같이 `owner_id`를 주입. **식별자가 없을 때만** 경고 로그 후 레거시(전체) 조회 허용 |
| | `off` | 강제 없음 (레거시와 동일) |

### 에이전트 ID 전달

HTTP `/tools`에서 쓰는 식별자:

1. **요청 헤더** (권장): `X-Memento-Agent-Id: code-reviewer`
2. **서버 기본값**: `MEMENTO_HTTP_DEFAULT_AGENT_ID=code-reviewer` (헤더가 없을 때만)

헤더·환경 변수로 읽은 값은 `ToolContext.agentId`에 설정되며, `strict`/`warn`에서 `owner_id` 미지정 recall에 자동으로 사용됩니다.

한글 같은 비 ASCII agent id 는 헤더에 percent-encoding(`encodeURIComponent`)으로 보냅니다. 서버는 풀고 양 끝 공백만 지울 뿐 Unicode 꼴(NFC, NFD)은 바꾸지 않습니다. 묶이지 않은 토큰이면 풀린 값이 owner 와 감사 기록에 들어갑니다. 묶인 토큰이면 풀린 값이 토큰의 `agent_id` 와 글자 그대로 같아야 하고, owner 는 토큰의 `agent_id` 입니다. 눈에 같은 한글이라도 NFC 와 NFD 처럼 Unicode 꼴이 다르면 403 이므로 토큰에 적은 꼴 그대로 보내거나 헤더를 빼세요. `/mcp` 와 묶인 agent 비교는 `X-Agent-Id` 도 같은 규칙으로 풉니다. ASCII id 는 그대로 보냅니다.

> `X-Agent-Id`는 MCP HTTP·audit 경로용입니다. `/tools` owner scope에는 `X-Memento-Agent-Id`(+ `MEMENTO_HTTP_DEFAULT_AGENT_ID`)를 쓰세요.

### 검색 호출 주체 표시 (`X-Memento-Caller`)

MCP HTTP(`/mcp`)의 `recall`, `memory_injection` 요청에 `X-Memento-Caller: hook` 을 달면 검색 telemetry(`memory.search.requested`, `candidates_retrieved`, `reranked`, `selected`/`empty`/`failed`, `memory.injection.item_filtered`)의 `extra_data` 에 `caller: "hook"` 이 남는다. 헤더가 없거나 `hook`, `model` 밖의 값이면 `caller: "model"` 로 센다. 다만 이 표시를 모르는 옛 판 둘은 서버가 `hook` 으로 본다: 옛 지침 훅(인자 모양으로 안다)과 stdio 로 붙은 옛 `memento-assistant`(클라이언트 이름으로 안다). 옛 `memento-assistant` 는 직접 부른 `recall()` 도 `hook` 으로 세므로, 첨부 글이 필요하면 0.1.5 이상으로 올린다. `extra_data.tool` 에는 `recall` 또는 `memory_injection` 이 남는다. 어느 기억이 나올지, 순위, 기각 게이트 판정에는 쓰이지 않는다. `hook` 이면 `recall` 결과 본문에서 첨부에서 읽은 글(그림 설명, 받아쓰기, 글자 인식, PDF 글)을 빼고 첨부 종류만 알린다. 질문마다 자동으로 검색하는 훅과 봇은 이 표시를 단다. 클라이언트가 스스로 적는 값이라 권한 판정에는 쓰지 않는다. `/tools` 도 같은 헤더를 읽고, stdio 는 `tools/call` 요청 `_meta` 의 `memento/caller` 를 읽는다. WebSocket 은 `model` 로 센다. `memento hook ...` 이 보내는 지침 recall 은 이 헤더를 자동으로 단다.

```bash
# MEMENTO_API_TOKENS 에 tools:invoke 스코프 토큰을 두고 사용 (권장)
curl -sS -X POST http://127.0.0.1:9001/tools/recall \
  -H "Authorization: Bearer $MEMENTO_API_TOKEN" \
  -H "X-Memento-Agent-Id: code-reviewer" \
  -H "Content-Type: application/json" \
  -d '{"query":"TypeScript 설정","type":"semantic"}'
```

> `ADMIN_API_KEY` Bearer 는 v2.0.0(#1241)부터 거절됩니다. `MEMENTO_API_TOKENS` 의 토큰 secret 을 쓰세요.

### 토큰에 agent 묶기 (#1258)

헤더 값은 클라이언트가 마음대로 정한다. 같은 `tools:invoke` 토큰으로 헤더만 바꾸면 다른 agent 행세가 된다. 막으려면 토큰 항목에 `agent_id` 를 둔다.

```bash
MEMENTO_API_TOKENS='[{"id":"codex","secret":"<hex>","scopes":["tools:invoke"],"agent_id":"codex"}]'
```

- 이 토큰으로 온 요청의 `ToolContext.agentId` 는 항상 `codex` 다. 헤더가 없어도 된다
- `X-Memento-Agent-Id`·`X-Agent-Id` 가 다른 값이면 **403** (`AGENT_ID_MISMATCH`)
- `agent_id` 가 빈 문자열이거나 문자열이 아니면 그 토큰 항목 전체가 무시된다
- `agent_id` 없는 토큰은 위 헤더 규칙 그대로

strict recall 필터·감사 로그가 이 값을 쓴다. owner 경계는 이 토큰 바인딩이 있을 때만 걸린다(#1285): 기억 id 를 받는 도구(`forget`·`pin`·`feedback`·`get_relations` 등)는 그 agent 의 기억만 다루고 남의 기억은 없는 기억처럼 응답하며, 이웃·관계 결과에서도 빠진다. 도구 인자 `owner_id`·`agent_id` 로 다른 agent 를 지정하면 거부된다(중첩 인자의 `owner_id`, `project_id` 도 최상위 값과 같이 검사한다. 중첩 `agent_id` 는 쓰이지 않는다). owner scope 가 `strict`, `warn` 일 때 `/tools` 의 owner scope 도구(`recall`, `memory_injection`, export)는 최상위에 이 토큰의 agent 를 채우므로, 중첩 인자에 준 다른 owner 는 400 없이 쓰이지 않고 자기 기억만 답한다. `/api/v1/agent` 도 같다: 남의 세션은 없는 세션처럼 보이고, 모든 agent 에 걸친 운영 경로(집계·운영 상태·provenance·승격 후보·retention·transcript import)는 403 이다. 헤더나 `MEMENTO_HTTP_DEFAULT_AGENT_ID` 로만 정한 agent 에는 이 경계가 걸리지 않으므로, 에이전트마다 토큰을 따로 발급할 때 함께 설정한다.

자동 세션 주입(세션 시작, pre-compact)도 같은 경계를 따른다. agent 가 묶인 토큰은 project 가 함께 묶여 있어도 자기 agent 의 기억(묶인 project 의 private, team, public 과 project 없는 private, public)만 주입받는다. `project_id` 를 빈 문자열로 저장한 기억도 project 없는 기억으로 본다. 세션의 주입 기록 되읽기(`GET /api/v1/agent/sessions/:id/injections`)도 같은 범위로 거르므로, 주입한 project 없는 자기 기억이 고른 항목과 제외 항목에 함께 나온다. 같은 project 의 남의 `team`, `public` 기억과 owner 가 없는 기억(project 에만 묶인 토큰이 쓴 기억 등)은 주입하지 않으므로, 이 토큰에는 `team` 표시가 주입을 넓히지 않는다. 기억은 지우지 않으며 `recall`, `memory_injection` 결과는 그대로다. project 에만 묶인 토큰과 묶이지 않은 토큰은 전처럼 그 project 의 `team`, `public` 공유를 받는다.

앵커 슬롯과 core, vault 기억은 agent 별로 나뉜다. agent 가 묶인 토큰은 자기 agent 의 슬롯과 core, vault 만 쓰고 읽는다. 앵커 조회는 토큰 범위 안 기억을 가리키는 슬롯만 보인다. 묶이지 않은 토큰과 stdio 는 요청한 agent 와 운영자 기본 칸 `default` 를 쓴다.

### 토큰에 project 묶기 (#1094)

헤더 값은 클라이언트가 마음대로 정한다. 토큰 항목에 `project_id` 를 두면 요청의 프로젝트가 고정된다.

```bash
MEMENTO_API_TOKENS='[{"id":"memento-dev","secret":"<hex>","scopes":["tools:invoke"],"project_id":"memento"}]'
```

- 이 토큰으로 온 요청은 항상 `ToolContext.projectId`와 `boundProjectId`가 `memento`다. 헤더가 없어도 된다
- `X-Memento-Project-Id`·`X-Project-Id` 가 다른 값이면 **403** (`PROJECT_ID_MISMATCH`)
- 도구 호출 시 인자 `project_id` 가 다르면 거절되고, 비어 있으면 토큰의 `project_id` 가 기본 주입된다
- `project_id` 가 없는 토큰은 기존 헤더 동작을 유지한다
- agent 없이 `project_id` 만 묶인 토큰은 앵커 슬롯과 core, vault 기억을 다루지 않는다. 이 저장소는 agent 별로만 나뉘어 project 칸이 없다. 조회는 비어 있을 때와 같은 답이고 저장은 거절된다(-32003)
- agent 없이 `project_id` 만 묶인 토큰은 owner 가 없다. 쓰는 도구(remember, feedback, forget 등)에 `owner_id`, `agent_id` 를 주면 400 이다(중첩 인자의 owner, project 값도 최상위 값과 같이 검사한다). 이 토큰이 만든 기억과 telemetry, 감사 기록에는 owner 와 agent 가 비어 있고, `X-Memento-Agent-Id` 헤더는 owner 로 쓰지 않는다. 조회 도구의 `owner_id` 필터는 그대로 쓴다. `/tools` 의 owner scope 는 이 토큰에 헤더 agent 로 필터를 넣지 않는다(범위는 묶인 project). 다른 owner 로 적힌 기존 기억은 `memory_id` 로 갱신하지 못한다. 답은 없는 기억과 같은 「memory_id를 찾을 수 없습니다」 다. 그런 기억은 읽기와 forget 은 되고, 고치려면 새로 저장하거나 묶이지 않은 토큰으로 갱신한다. `/api/v1/agent` 의 쓰기(세션, 이벤트, 개인 지식 저장)도 같다: 본문, `scope`, `events[].scope` 에 `owner_id` 를 주면 403 이고, 이 토큰이 만든 세션과 기록에는 owner 가 없다. 이 토큰의 세션 주입(세션 시작, pre-compact)은 이 토큰이 저장한 owner 없는 기억도 묶인 project 안에서 고른다. `owner_id` 를 빈 문자열로 저장한 기억도 owner 없는 기억으로 보므로, 그중 project 없는 기억은 project 없는 owner 없는 기억과 같이 owner 없는 세션의 주입에서 빠진다(같은 session, process, project 의 행과 `recall` 결과는 그대로다). 업그레이드 전에 owner 를 주고 시작한 진행 중 세션에 쓰면 409 다(owner 를 주면 403). 그 세션의 읽기와 DELETE 는 된다. 그 세션은 `DELETE /api/v1/agent/sessions/:id` 로 닫고 새로 시작한다. 어댑터는 `MEMENTO_OWNER_ID` 를 비워 둔다. `MEMENTO_PROJECT_SCOPE_ENABLED=false` 인 설치에서는 이 규칙을 쓰지 않는다

도구 레지스트리의 결과 캐시는 기본으로 꺼집니다. `ToolRegistry`에서 `enableCaching: true`로 켜면 호출자의 agent·project와 토큰 바인딩별로 결과를 분리하고, 같은 호출자가 같은 도구·인자로 다시 호출하면 캐시를 재사용합니다.

### 레거시 NULL 데이터 opt-out

기존 DB에 `owner_id = NULL`인 기억이 많고, HTTP recall에서 **소유자 미지정 전체 조회**를 유지해야 한다면:

- 단기: `MEMENTO_OWNER_SCOPE_MODE=warn` — 에이전트 ID가 없을 때 경고만 남기고 전체 조회 유지(ID가 있으면 여전히 주입)
- 완전 해제: `MEMENTO_OWNER_SCOPE_MODE=off`

`strict`/`warn`에서 에이전트 스코프로 필터된 recall에는 `owner_id`가 NULL인 기억이 **포함되지 않습니다**. NULL 데이터를 계속 공유하려면 마이그레이션으로 `owner_id`를 채우거나, 위 opt-out을 사용하세요.

## context.agentId 자동 설정

HTTP `/tools`는 `X-Memento-Agent-Id` 요청 헤더(대소문자 무시) 또는 `MEMENTO_HTTP_DEFAULT_AGENT_ID` 환경 변수에서 에이전트 식별자를 읽어 `ToolContext.agentId`에 설정합니다. MCP stdio 경로는 클라이언트·어댑터가 `context.agentId`를 설정하는 방식을 그대로 사용하며, owner-scope 미들웨어는 타지 않습니다(파라미터 `owner_id`로만 격리).

HTTP owner scope와의 연동은 위 **HTTP owner scope** 절을 참고하세요.

## 프로젝트 기본값 (X-Memento-Project-Id, #1270)

HTTP `/mcp`·`/tools`는 `X-Memento-Project-Id` 요청 헤더(최대 200자, 공백만 있으면 무시)를 읽어 `ToolContext.projectId`에 설정합니다. `remember`는 **신규 저장**에서 `project_id` 인자를 생략했을 때만 이 값을 기본 `project_id`로 씁니다. 명시 `project_id` 인자가 항상 우선합니다. `memory_id`·`update_mode`로 기존 기억을 갱신할 때는 헤더를 적용하지 않습니다(기존 `project_id` NULL 행 갱신이 깨지지 않도록). `recall`·`memory_injection` 필터는 변경되지 않으며, `project_id`를 주지 않으면 여전히 전체 프로젝트를 검색합니다. 헤더가 없으면 동작은 이전과 같습니다.

Claude Code 예시(저장소별 로컬 scope, 커밋하지 않음):

```bash
claude mcp add --scope local --transport http memento http://localhost:9001/mcp \
  --header "X-API-Key: <key>" --header "X-Memento-Project-Id: memento"
```

`memento connect project` 를 저장소 안에서 실행하면 이 헤더를 Claude Code(local scope)·Codex(`.codex/config.toml`)·Cursor(`.cursor/mcp.json`) 설정에 한 번에 씁니다. 프로젝트 이름은 `--project-id` → `MEMENTO_PROJECT_ID` → 저장소 폴더명 순입니다. URL·API key 는 각 클라이언트의 전역 memento 설정에서 복사하고, 전역 설정이 없는 클라이언트는 `skipped` 로 건너뜁니다. 저장소 파일에는 API key 가 들어가므로 git 이 무시하지 않으면 `.git/info/exclude` 에 추가합니다. `--dry-run` 은 아무것도 쓰지 않습니다. 한글처럼 ASCII 가 아닌 이름은 percent-encoding 해서 씁니다. 서버는 이를 풀어 NFC 로 맞추며, 200자 상한은 푼 값에 적용합니다. 직접 헤더를 적을 때도 ASCII 가 아닌 이름은 percent-encoding 하세요.
이미 git 이 추적하는 `.cursor/mcp.json` 이나 `.codex/config.toml` 은 API 토큰이 커밋되지 않도록 쓰지 않고 `skipped` 로 건너뜁니다.

```bash
cd ~/git/my-repo && memento connect project            # project_id = my-repo
memento connect project --project-id memento --dry-run
```

## 프로젝트 브리프 (include_project_brief, #1271)

여러 AI 가 한 프로젝트를 이어받을 때 읽을 기준 문서입니다. 브리프는 별도 테이블이 아니라 `project_id` 와 태그 `project-brief` 를 가진 **semantic** 기억이며(다른 타입은 태그가 있어도 무시), 같은 프로젝트에 여러 행이 있으면 `created_at` 이 가장 최근인 행이 현재 판입니다.

- **작성**: `remember(type: "semantic", tags: ["project-brief"], project_id: "<프로젝트>", content: "<기획·결정·다음 할 일>")` — 헤더가 있으면 `project_id` 생략 가능
- **갱신**: `remember(memory_id, update_mode: "replace", expected_version, project_id, ...)` — 다른 AI 가 먼저 고쳤으면 `memory_version_conflict`(409). 갱신은 헤더를 쓰지 않으므로 `project_id` 를 명시합니다
- **주입**: `memory_injection(include_project_brief: true)` 는 질의와 무관하게 브리프 전문을 저장 자료 경계 안 맨 앞에 싣고 응답에 `project_brief: { memory_id, project_id, version, included }` 를 붙입니다. 브리프는 `token_budget` 과 별도입니다. 기본(`false`) 호출에는 브리프가 있을 때 포인터 한 줄만 붙습니다
- 프로젝트는 `project_id` 인자 → `X-Memento-Project-Id` 순으로 정합니다. 검색 필터에는 영향이 없고, 프로젝트를 알 수 없으면 결과가 이전과 같습니다. `owner_id` 를 주면 브리프도 그 소유자 것만 봅니다

매 턴 전문을 실으면 턴마다 같은 문서가 반복되므로 `true` 는 세션 시작과 compact 직후에만 씁니다. 훅이 있는 클라이언트(Claude Code `SessionStart`, Codex `SessionStart`)는 그 훅에서 `true` 호출을 지시하고, 훅이 없는 클라이언트는 도구 설명의 안내를 따릅니다.

## 오케스트레이션 템플릿 (#673)

여러 reader 에이전트 + **단일 writer** 패턴의 참조 구현:

- [`apps/multi-agent-orchestration/README.md`](../../../apps/multi-agent-orchestration/README.md)
- GitHub [#673](https://github.com/jee1/memento/issues/673) — orchestration 템플릿

owner scope·writer 격리 설계는 [#664](https://github.com/jee1/memento/issues/664)를 참고하세요.

## Compare-and-swap 갱신 (Issue #1093 Phase 1)

다중 에이전트가 같은 `memory_id`를 갱신할 때 race를 막으려면 `remember`에 `expected_version`을 함께 보냅니다.

```json
{
  "type": "semantic",
  "memory_id": "mem_abc123",
  "update_mode": "replace",
  "expected_version": 1,
  "content": "갱신된 내용",
  "owner_id": "code-reviewer",
  "project_id": "my-project"
}
```

- `memory_item.version`이 NULL이면 **1**로 간주합니다. 성공 시 `version`이 1 증가하고 응답에 새 `version`이 포함됩니다.
- `expected_version`을 생략하면 기존과 동일하게 무조건 갱신합니다(version 컬럼은 건드리지 않음).
- `owner_id`·`project_id` 스코프가 다르면 갱신되지 않습니다(타 소유자 데이터 노출 없음).
- 버전 불일치는 HTTP `/tools/remember` **409** (`memory_version_conflict`)입니다.

## 하위 호환성

owner_id 기능은 기존 코드와 완전히 하위 호환됩니다. 기존 데이터는 모두 `owner_id = NULL`을 유지하며, `owner_id`를 지정하지 않은 기존 코드는 변경 없이 이전과 동일하게 동작합니다. 새로운 필드를 사용해야만 다중 에이전트 분리 기능이 활성화됩니다.

> **HTTP 참고:** 위 하위 호환 설명은 MCP와 구코드 경로 기준입니다. HTTP `/tools/recall`, `/tools/memory_injection`, `/tools/export`는 기본 `MEMENTO_OWNER_SCOPE_MODE=strict`라서, `owner_id`를 생략해도 에이전트 ID로 자동 필터되거나(없으면 400) NULL 기억이 스코프 결과에 안 잡힐 수 있습니다. 전체 조회가 필요하면 `warn`/`off` 또는 위 «레거시 NULL 데이터 opt-out»을 보세요.
