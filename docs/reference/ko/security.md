# 보안 참고 (Security Notes)

HTTP 관리 서버를 열면 **브라우저 세션**, **스코프드 API 토큰**이 서로 다른 경로를 보호합니다. 대시보드·그래프는 쿠키 세션(로그인 키 `ADMIN_API_KEY`)으로, programmatic MCP·quality API는 `MEMENTO_API_TOKENS` 의 Bearer 토큰으로 나뉘므로, 배포 전에 어떤 표면을 어디에 노출할지 먼저 정한 뒤 아래 설정을 맞추면 됩니다.

## Production dependency audit (#756 / #909 / #942)

- **CI gate**: `.github/workflows/security-check.yml`가 두 레인을 돌립니다. ① production 레인 — `node scripts/check-production-audit-fixable.mjs` (`npm audit --omit=dev`), **fixable High/Moderate/Critical이 1건이라도 있으면 실패**. ② full-tree 레인 (#909) — 같은 스크립트에 `--include-dev`, dev 포함 전체 트리에서 **wanted 범위로 고칠 수 있는 High/Critical**만 실패시킵니다(major 업그레이드로만 풀리는 건은 제외). 두 레인 뒤의 `npm audit summary` 스텝이 전체 결과를 job summary 에 남깁니다.
- **정책**: wanted 범위(minor/patch) 안에서만 해소합니다. `npm audit fix --force`·`overrides`로 ML 스택을 끌어올리지 않습니다 (`AGENTS.md` deps wanted-only).
- **수용 목록 (#942)**: 게이트의 진실 원본은 `security/accepted-audit.json` 입니다. upstream-blocked(고칠 수 없는) 항목이 목록에 없으면 Security Check 가 실패합니다. 목록과 아래 Upstream-blocked 표는 `scripts/lib/accepted-audit-allowlist.spec.ts` 가 집합 동일성으로 검증하므로, 새 수용 항목은 **표와 JSON 을 같은 PR 에서** 고쳐야 합니다. full-tree 레인에서 major-only 수정만 있는 High 도 자동 통과가 아니라 이 목록에 올려야 통과합니다.
- **Upstream-blocked (accepted risk, no force-override)** — 2026-11-18 재측정:

| Package path | Advisory / notes | Why blocked | Tracking |
|--------------|------------------|-------------|----------|
| `picomatch` | [GHSA-fc5q-39xc-vjpf](https://github.com/advisories/GHSA-fc5q-39xc-vjpf) (High), dev 전용. 이 원인을 거쳐서만 걸리는 `tinyglobby`, `fdir`, `vite`, `vitest`, `@vitest/coverage-v8`, `@typescript-eslint/*` 는 목록에 따로 올리지 않는다(자체 권고가 생기면 목록에 없어 게이트가 막는다) | 수정 버전이 없다(권고 범위 `<=4.0.7`, npm 최신 4.0.7). 운영 트리(`--omit=dev`)에는 없다 | #1764 |

- **High 8건 처리 대장 (#909)** — 2026-09-16 측정 (`npm audit`: high 0 / moderate 3, `--omit=dev`: high 0):

| 패키지 (경로) | 취약점 ID | 조치 또는 수용 사유 | 재검토 조건 |
|---------------|-----------|---------------------|-------------|
| `@huggingface/transformers` (direct, prod) | 집계 노드 — `onnxruntime-node` · `sharp` 경유 | **조치 완료 (검증됨)** — lockfile `4.3.0` (`^4.2.0` 범위 내 bump, #989) | 신규 advisory 발생 시 |
| `adm-zip` ← `onnxruntime-node` ← `@huggingface/transformers` (prod) | [GHSA-xcpc-8h2w-3j85](https://github.com/advisories/GHSA-xcpc-8h2w-3j85) (High), [GHSA-vwc7-r8mq-g2x9](https://github.com/advisories/GHSA-vwc7-r8mq-g2x9) (Moderate) | **조치 완료 (검증됨)** — 전이 `adm-zip@0.6.1` via `onnxruntime-node@1.30.0` (#989) | 신규 advisory 발생 시 |
| `onnxruntime-node` ← `@huggingface/transformers` (prod) | `adm-zip` 경유 (자체 advisory 없음) | **조치 완료 (검증됨)** — lockfile `onnxruntime-node@1.30.0` via `@huggingface/transformers@4.3.0` (#989) | 신규 advisory 발생 시 |
| `sharp` (← `@huggingface/transformers`, prod) | [GHSA-f88m-g3jw-g9cj](https://github.com/advisories/GHSA-f88m-g3jw-g9cj) (libvips, `sharp>=0.35` 필요), [GHSA-rgj7-g3m4-5g8c](https://github.com/advisories/GHSA-rgj7-g3m4-5g8c) (libheif, `sharp>=0.35.4` 필요) | **조치 완료 (검증됨)** — lockfile `0.35.4` via `@huggingface/transformers@4.3.0` (#989); root 직접 의존 제거 (#993) | sharp major 발생 시 |
| `brace-expansion` (dev — eslint / minimatch / glob / rimraf / test-exclude, 6 노드) | [GHSA-3jxr-9vmj-r5cp](https://github.com/advisories/GHSA-3jxr-9vmj-r5cp), [GHSA-mh99-v99m-4gvg](https://github.com/advisories/GHSA-mh99-v99m-4gvg), [GHSA-rgw5-rvv9-x895](https://github.com/advisories/GHSA-rgw5-rvv9-x895) (모두 High, ReDoS/OOM DoS) | **조치 완료 (검증됨)** — lockfile-only bump: `1.1.15→1.1.18`, `2.1.1→2.1.4`, `5.0.6→5.0.9` | 신규 advisory 발생 시. dev 게이트가 자동 감시 |
| `js-yaml@4.3.0` (dev — `eslint@8.57.1` → `@eslint/eslintrc@2.1.4`) | [GHSA-5p4m-2wfm-xmqj](https://github.com/advisories/GHSA-5p4m-2wfm-xmqj) (High, `!!omap` quadratic CPU), [GHSA-2883-xcg3-v3hh](https://github.com/advisories/GHSA-2883-xcg3-v3hh) (High, `maxTotalMergeKeys` 우회) | **조치 완료 (검증됨)** — lockfile bump `4.3.0→4.3.2` | eslint 8 은 EOL. eslint 10 major 는 별도 이슈 |
| `nanoid@3.3.15` (dev — `vitest` → `vite` → `postcss`) | [GHSA-28wg-ghj8-5hjv](https://github.com/advisories/GHSA-28wg-ghj8-5hjv), [GHSA-2v37-7h3g-55p8](https://github.com/advisories/GHSA-2v37-7h3g-55p8) (High, 무한 루프 DoS) | **조치 완료 (검증됨)** — lockfile bump `3.3.15→3.3.18` | `postcss` bump 와 함께 재검증 |
| `postcss@8.5.15` (dev — `vitest@3.2.7` → `vite@7.3.6`) | [GHSA-r28c-9q8g-f849](https://github.com/advisories/GHSA-r28c-9q8g-f849) (High, sourceMappingURL path traversal), [GHSA-fxqj-rqcc-2cmp](https://github.com/advisories/GHSA-fxqj-rqcc-2cmp) (Moderate, 불완전 수정) | **조치 완료 (검증됨)** — lockfile bump `8.5.15→8.5.28` | vite/vitest 업그레이드 시 재검증 |

- **Vitest 개발 의존성 경고 조치**: `vitest` · `@vitest/mocker` · `@vitest/coverage-v8`를 `4.1.12`로 갱신해 [수동 mock 코드 주입](https://github.com/advisories/GHSA-qxg6-89mg-rqv8)과 [Windows 경로 우회](https://github.com/advisories/GHSA-xp26-3454-mjgp)를 수정했다. 두 공지는 공개 mocker/interceptor 플러그인의 WebSocket 경로에 해당하며 일반 Node 테스트 실행은 해당 핸들러를 등록하지 않는다. dev 게이트는 High/Critical만 차단하며, Moderate의 minor/patch 수정은 의존성 유지보수에서 처리한다.
- **CI**: `Full npm audit (dev included)` 스텝(`--include-dev`)이 wanted 범위에서 고칠 수 있는 High/Critical 을 막고, `npm audit summary` 스텝이 전체 목록을 job summary 에 남긴다. dev 취약점이 다시 조용히 쌓이지 않는다.
- **Exploitability note**: 로컬 임베딩(`minilm`) 경로에서만 해당 transitive가 로드됩니다. ZIP/이미지 입력을 신뢰하지 않는 운영에서는 노출면이 제한적입니다. 새 fixable High/Moderate가 생기면 CI가 막습니다.

## HTTP API 인증·인가

- **현재 상태**: HTTP 서버는 **분리된 신뢰 모델**을 사용합니다.
  - `/auth/session` — 쿠키 기반 브라우저 세션 시작
  - `/admin/*`, `/api/*` — **브라우저 세션이 필요합니다**
  - `/tools/*`, `/mcp`, `/messages`, `/api/v1/agent` — **`tools:invoke` 스코프**, 또는 아래처럼 나눈 `tools:read`, `tools:write` 스코프 토큰 (`Authorization: Bearer` 또는 `X-API-Key`)
  - `tools:invoke` 대신 `tools:read`, `tools:write` 로 나눈 토큰은 도구와 `/api/v1/agent` 라우트마다 선언된 접근에 맞는 스코프가 필요하다. 저장된 자료를 돌려주면 `tools:read`, 바꾸거나 지우면 `tools:write`, 둘 다면 둘 다. 쓰기 라우트가 기억 본문(주입 글)을 함께 돌려주는 경우 읽기 스코프가 없으면 본문을 빼고 `injection_withheld: "read_scope"` 를 붙이며, 세션 블록은 id 와 상태만 준다.
  - `/api/v1/quality/*`, `/api/v1/maintenance/*`, `/api/v1/audit/*` — **`admin:destructive` 스코프** 토큰 (programmatic 관리 API)
- **스코프드 토큰 (`MEMENTO_API_TOKENS`)**: JSON 배열로 여러 키를 설정합니다. 각 항목의 `secret`은 최소 32자 이상이어야 합니다(32자 미만 항목은 경고 로그 후 무시). 예:
  ```json
  [
    { "id": "agent-tools", "secret": "<hex>", "scopes": ["tools:invoke"] },
    { "id": "ops-admin", "secret": "<hex>", "scopes": ["admin:destructive", "tools:invoke"] }
  ]
  ```
  `tools:invoke`만 있는 토큰은 quality API에 **403 Forbidden** 됩니다.
- **토큰별 agent 신원 (`agent_id`, #1258)**: 토큰 항목에 `"agent_id": "codex"` 를 두면 그 토큰의 요청은 항상 agent `codex` 로 처리되고, 다른 `X-Memento-Agent-Id`·`X-Agent-Id` 는 403 입니다. 없으면 헤더 값을 그대로 믿습니다(사칭 가능). 에이전트마다 토큰을 나눌 때 함께 설정하세요. 자세한 내용은 [다중 에이전트 가이드](../../guides/ko/multi-agent-usage.md)를 참고하세요.
- **묶인 토큰의 전역 도구 제한**: `agent_id` 가 묶인 토큰은 DB 전체에 작용하는 `introspection_heal`·`cleanup_memory`·`migrate_embeddings` 를 호출할 수 없고(403), WebSocket `anchor_map_updates` 구독도 자기 agent 로 고정됩니다. `admin:destructive` 스코프가 있어도 묶인 토큰은 `/api/v1/quality/*`, `/api/v1/maintenance/*`, `/api/v1/audit/*` 에서 403 이고, `wipe_memory` 는 자기 owner(묶인 project 가 있으면 그 project) 안의 기억만 지웁니다. 범위 밖 id 는 없는 id 와 같은 응답입니다. 이 작업은 agent 가 묶이지 않은 운영자 토큰으로 실행하세요.
- **`wipe_memory` 가 지우는 것과 남기는 것**: 지우는 것은 기억 행과 그 기억에 딸린 행(임베딩과 벡터 색인, 관계, 링크, 태그, 피드백, 내용 이력, 검토와 대체 후보, FTS 색인)입니다. 에이전트 승격 후보 중 그 기억이 된 행(`memory_id`), 그 기억을 병합 대상으로 가리키는 행(`merge_target_memory_id`), 그 기억과 범위(종류, owner, project, process)가 같은 세션의 후보 중 정규화한 본문(공백을 하나로, 소문자)이 그 기억의 본문이나 위 두 행의 본문과 같은 행은 본문을 비우고, 아직 pending 이면 `rejected`(`memory_wiped`)로 닫습니다. 같은 글로 이미 다른 기억이 된 approved 후보와 그 기억은 그대로 둡니다(wipe 는 요청한 id 만 지웁니다). 같은 후보가 다시 만들어지지 않도록 행과 fingerprint 는 남깁니다. `zero_fill`(기본 켬)은 지우는 순간의 본문, 태그, FTS 색인 용어, 벡터 바이트를 0 으로 덮고 WAL 을 TRUNCATE 체크포인트합니다. 응답 `wal_checkpoint` 가 `complete` 가 아니면(`busy`, `failed`, `skipped`) WAL 정리는 다음 TRUNCATE 체크포인트까지 남습니다. 그 전에 고친 본문의 옛 판, 이미 지운 내용 이력처럼 `secure_delete` 없이 풀린 페이지는 덮지 못하니, 남김없이 없애려면 운영자가 `VACUUM` 을 실행하세요. 남기는 것은 두 가지입니다. 감사 기록(`audit_log`, `memory_forgetting_event`, `memory_supersede_event`, `procedural_execution_evidence`)에는 지운 기억의 id 와 해시가 남고 본문은 남지 않습니다. 기억을 만든 원천 에이전트 관찰 기록(`agent_observation.payload_json`, 사용자 프롬프트와 도구 결과 원문)은 wipe 대상이 아닙니다. 원천 관찰은 세션을 지우거나(`DELETE /api/v1/agent/sessions/:id`, 그 세션의 관찰과 후보가 함께 지워짐) 보존 기한으로 정리합니다. 보존 일수는 관찰을 받을 때 `MEMENTO_AGENT_OBSERVATION_RETENTION_DAYS`(기본 30, 1~90)로 정해지고, 기한이 지난 원문은 운영자가 `POST /api/v1/agent/retention:enforce` 를 호출하면 비워집니다.
- 같은 제한이 `get_introspection_summary`·`forgetting_stats`·`performance_stats` 에도 적용됩니다. 이 도구들은 owner 를 가리지 않고 전체 기억의 통계와 id 를 돌려줍니다.
- **절차 기억 갱신·비교**: workflow·skill로 찾는 갱신 대상은 요청의 owner·project 안에서 선택합니다. 묶인 호출자의 recall 버전 비교·목록은 자기 소유의 활성 기억만 포함하며, 소유자 바인딩이 없는 운영자·stdio의 비교 범위는 유지합니다.
- 같은 제한이 국소 검색과 관계 추출에도 적용됩니다. 바인딩된 토큰은 `search_local` 의 중첩 `predecessor_ids` 와 `extract_relations` 에서 다른 agent 소유의 기억 식별자에 접근하거나 관계를 맺지 못합니다.
- `project_id` 만 묶인 토큰(`MEMENTO_PROJECT_SCOPE_ENABLED`, #1094)도 같은 전역 도구, `/api/v1/quality/*`, `/api/v1/maintenance/*`, `/api/v1/audit/*`, `/api/v1/agent` 운영 경로(집계, retention, promotion 승인 등)에서 403 입니다. `/api/v1/agent` 의 `project_id` 는 묶인 project 로 고정되고, 다른 project 의 세션은 404 로 응답합니다. 앵커 슬롯과 core, vault 기억은 agent 별로만 나뉘어 이 토큰은 다루지 않습니다. 조회는 비어 있을 때와 같은 응답이고 저장은 -32003 으로 거절합니다. 이 토큰은 owner 가 없어 쓰는 도구에 `owner_id`, `agent_id` 를 주면 400 이고, `/api/v1/agent` 쓰기 라우트(세션, 이벤트, 개인 지식 저장)에서 같은 값을 주면 403 이며, 만든 기억과 telemetry, 감사 기록의 owner 와 agent 는 비어 있습니다(`X-Memento-Agent-Id` 헤더를 owner 로 쓰지 않습니다). 아래 `/tools` owner scope 도 이 토큰에는 걸지 않습니다. 업그레이드 전에 owner 를 주고 시작한 진행 중 세션에 쓰면 409 입니다(owner 를 주면 403). 그 세션의 읽기와 DELETE 는 됩니다. 그 세션은 `DELETE /api/v1/agent/sessions/:id` 로 닫고 새로 시작하세요. 어댑터는 `MEMENTO_OWNER_ID` 를 비워 두세요.
- **agent 별 저장소**: agent 가 묶인 토큰의 앵커 슬롯과 core, vault 기억은 그 agent 칸에만 쓰고 읽습니다. 묶이지 않은 운영자 토큰과 stdio 는 운영자 기본 칸 `default` 를 씁니다. 이 동작 전 버전에서는 묶인 토큰의 core, vault 가 기본 칸에 저장됐습니다. agent 를 묶은 토큰을 써 온 운영자는 기본 칸의 항목을 훑어보고 모르는 항목을 정리하세요(읽기 전용): `sqlite3 -readonly "${DB_PATH:-$HOME/.memento/memory.db}" "SELECT 'core', key, updated_at FROM core_memory WHERE agent_id = 'default' UNION ALL SELECT 'vault', key, created_at FROM knowledge_vault WHERE agent_id = 'default' AND deleted_at IS NULL ORDER BY 3 DESC"`
- **`ADMIN_API_KEY`**: 브라우저 대시보드 `/auth/session` 로그인 키입니다. v2.0.0(#1241)부터 programmatic 표면에는 쓰이지 않습니다. `MEMENTO_API_TOKENS` 없이 이 키만 두면 programmatic 표면은 401 이고 기동 로그에 오류가 남습니다. 32자 이상 임의 값을 씁니다(`openssl rand -hex 32`). 32자 미만이거나 환경 변수 이름 모양(대문자로 시작하는 SCREAMING_SNAKE_CASE, 예: `FOO_BAR`)이면 루프백 바인드는 경고만 하고, 루프백이 아닌 바인드(`0.0.0.0`, `::`, LAN 주소)는 `MEMENTO_API_TOKENS` 나 `MEMENTO_ALLOW_INSECURE_HTTP_ADMIN` 이 있어도 기동하지 않습니다. 도커 배포는 호스트에 127.0.0.1 로만 게시해도 컨테이너 안에서 `0.0.0.0` 으로 바인드하므로 기동하지 않습니다.
- **권장 사용**: 특별한 이유가 없다면 HTTP 서버는 **루프백 또는 내부망**에만 두세요. 브라우저 대시보드/그래프는 서버와 동일 출처에서 열어 세션 쿠키가 다른 오리진으로 퍼지지 않게 유지하세요.
- **운영 환경**: programmatic 접근에는 스코프드 토큰을 사용하고, 의도적으로 노출하는 경우가 아니면 `MEMENTO_HTTP_BIND_HOST`를 루프백으로 유지하세요.
- **원격 접속**: memento 는 OAuth 를 구현하지 않습니다. 다른 기기에서 쓰려면 TLS 프록시·터널 뒤에 두고 스코프드 토큰으로 인증합니다 — [원격 MCP 접속 가이드](../../guides/ko/remote-mcp-access.md), 결정 근거 [ADR #1343](../../adr/2026-10-13-issue-1343-remote-mcp-auth.md).
- **브라우저 비밀 처리**: 서버는 브라우저 자산에 API secret을 전달하지 않습니다. 운영자는 `/auth/session`으로 로그인하고(`ADMIN_API_KEY`), 서버는 HTTP-only 세션 쿠키로 교환합니다. **`/dashboard`가 권장 진입점**이며, **`/graph`를 직접 열어도 같은 세션 모델로 로그인/재인증**할 수 있습니다. **브라우저 세션이 생긴 뒤에만 그래프 화면이 열립니다.** 두 정적 페이지 모두 secret을 JavaScript로 부트스트랩하지 않습니다.
- **CORS**: `CORS_ALLOWED_ORIGINS` 환경 변수로 허용 오리진을 제한할 수 있습니다. 비어 있으면 크로스 오리진 요청을 허용하지 않습니다.

## 다중 에이전트 owner scope (HTTP)

- **`/tools/recall`, `/tools/memory_injection`, `/tools/export`**: 기본 `MEMENTO_OWNER_SCOPE_MODE=strict` — `owner_id` 미지정 시 `X-Memento-Agent-Id` 또는 `MEMENTO_HTTP_DEFAULT_AGENT_ID`로 자동 필터. 식별자가 없으면 **400**.
- **레거시 opt-out**: `owner_id = NULL` 데이터를 HTTP recall에서 전역 조회하려면 `MEMENTO_OWNER_SCOPE_MODE=warn`(경고만) 또는 `off`(강제 없음)로 완화하세요. 상세: [`docs/guides/ko/multi-agent-usage.md`](../../guides/ko/multi-agent-usage.md).

## HTTP programmatic 감사 로그 (JSONL + hash chain)

- **범위**: `/tools/*`, `/api/v1/agent/*`, `/api/v1/quality/*`, `/api/v1/maintenance/*`, `/api/v1/audit/*`, 보호된 MCP HTTP 경로(`/mcp`, `/messages`)의 programmatic 호출을 JSONL과 SQLite hash chain에 기록합니다. MCP stdio tool dispatch도 SQLite chain에 기록합니다.
- **기본 경로**: `MEMENTO_HTTP_AUDIT_LOG_PATH` 미설정 시 DB 파일과 같은 디렉터리의 `http-audit.jsonl` (`{dirname(DB_PATH)}/http-audit.jsonl`).
- **JSONL 필드 계약**: `{ ts, key_id, route, tool, owner_id, agent_id, latency_ms, status }`. SQLite `audit_log`는 `transport`, `action`, `target_uri`, evidence/coverage 상태, `previous_hash`, `current_hash`를 추가합니다. raw credential·argument·output·memory content는 기록하지 않습니다. 묶인 토큰 호출의 `target_uri` owner 칸은 그 행의 `owner_id` 칸과 같은 값입니다(owner 가 없으면 `default`). 묶이지 않은 호출의 도구 감사 행은 처리기가 받은 인자(중첩 인자를 펼친 값)의 owner 를 적고, 같은 요청의 HTTP 감사 행은 본문 최상위 owner 를 적어 두 행의 owner 가 다르기도 합니다. 토큰을 확인한 뒤 거절한 요청(스코프, agent, project 불일치)의 감사 행 actor 는 그 토큰의 id 입니다.
- **key_id**: `req.programmaticAuth.keyId`(향후 #662 API 키 테이블) 우선, 없으면 Bearer/X-API-Key 자격 증명 SHA-256 접두(12자), 비표준 `Authorization`은 `legacy-key`, 브라우저 세션 쿠키는 `session`, 그 외 `anonymous`.
- **정책**: JSONL은 `MEMENTO_HTTP_AUDIT_MODE=best-effort`로 유지합니다. SQLite chain은 `MEMENTO_AUDIT_MODE=best-effort`가 기본이며, `strict`에서는 actor/table coverage를 확보하지 못한 `delete`·`admin`을 실행 전에 거절합니다. `auth_denied`는 이미 401/403으로 거절된 상태로, 가능한 경우 불완전 record를 남깁니다.
- **owner_id / agent_id**: 요청 body의 `owner_id`·`agent_id`, 헤더 `X-Memento-Agent-Id`·`X-Agent-Id`, ToolContext(`agentId`)에서 best-effort 추출합니다.
- **조회·보존**: `/api/v1/audit/entries`, `/api/v1/audit/export`는 `admin:destructive` scope가 필요합니다. append-only chain에는 자동 purge가 없으므로 DB backup과 verified export archive를 사용합니다. 자세한 evidence/retention 정책은 [해시 체인 감사 로그](./audit-log.md)를 보세요.

## HTTP rate limit

- **버킷**: `/tools/*`, MCP HTTP(`/mcp`·`/messages`), `/api/v1/agent/*`, `/admin/*` 조회, `/admin/*` 쓰기가 각각 **별도** 한도입니다 (`express-rate-limit`, 15분 고정 창). `/admin/*`의 조회는 `GET`·`HEAD`·`OPTIONS`, 쓰기는 그 외 메서드입니다 (#1158).
- **기본값**: tools 100회/15분, mcp 1500회/15분(운영 키당 최대 약 480회의 3배), agent 600회/15분, admin 조회 300회/15분, admin 쓰기 30회/15분. 대시보드는 한 번 열 때 패널마다 `/admin/*`를 조회하므로 조회 예산이 쓰기와 분리돼 있어야 조회가 예산을 소진해도 운영자가 잡을 실행할 수 있습니다.
- **환경 변수**: `MEMENTO_HTTP_RATE_LIMIT_TOOLS`, `MEMENTO_HTTP_RATE_LIMIT_MCP`, `MEMENTO_HTTP_RATE_LIMIT_AGENT`, `MEMENTO_HTTP_RATE_LIMIT_ADMIN_READ`, `MEMENTO_HTTP_RATE_LIMIT_ADMIN` (정수, 창당 최대 요청 수). `MEMENTO_HTTP_RATE_LIMIT_DISABLED=1` 또는 `NODE_ENV=test`면 비활성화.
- **429 응답**: 초과 시 `429 Too Many Requests`와 `Retry-After`(초) 헤더를 반환합니다.
- **인증 실패 한도**: `/tools`, `/auth`, `/admin`, `/api`, `/mcp`, `/messages` 의 401 응답을 IP 별로 셉니다. 기본 100회/15분(`MEMENTO_HTTP_RATE_LIMIT_AUTH_FAILURES`)을 넘으면 그 IP 의 요청은 올바른 자격증명이어도 창이 끝날 때까지 429 입니다. 프록시 뒤에서는 `MEMENTO_TRUST_PROXY` 를 설정해야 클라이언트마다 따로 셉니다.
- 버킷 limiter 는 인증 뒤에서 동작하고, 키는 검증된 토큰 id 와 대시보드 세션만 씁니다. 검증 전 자격증명이나 쿠키로는 새 예산을 만들 수 없습니다. `/api/v1/quality`, `/api/v1/maintenance`, `/api/v1/audit` 도 admin 조회/쓰기 버킷을 씁니다.
- **키 (누구의 예산인가)**: `express-rate-limit` 기본 키는 `req.ip` 하나라 Docker 포트 퍼블리싱·리버스 프록시 뒤에서는 모든 브라우저·탭·기기·스크립트가 **한 카운터**를 공유했습니다 (#1161). 이제 키는 **API 키(`Authorization: Bearer`·`X-API-Key` 해시) → 대시보드 세션 id 해시 → IP** 순으로 정해집니다. 서로 다른 세션은 독립 예산을 갖고, 같은 세션의 여러 탭은 한 예산을 공유합니다. 자격증명·세션 id 는 해시만 쓰고 원문은 보관하지 않습니다.
- **`MEMENTO_TRUST_PROXY`**: 미인증 요청만 IP 로 떨어지므로, 프록시 뒤에서는 이 설정이 없으면 미인증 몫이 프록시 IP 하나로 합쳐집니다. 기본값은 **미설정**이고 그때 `X-Forwarded-For`를 **무시**합니다 — 헤더를 신뢰하면 누구나 위조해 키를 바꿔 한도를 우회할 수 있기 때문입니다. 허용 형식은 Express `trust proxy` 와 같습니다: 홉 수(`1`), `loopback`·`linklocal`·`uniquelocal`, IP·CIDR 목록(쉼표 구분), `true`/`false`. `true` 는 모든 헤더를 신뢰하므로 경고를 남기며 권장하지 않습니다. 해석할 수 없는 값은 경고 후 **무시**합니다(헤더 미신뢰 유지).

## 요청 본문 상한

- HTTP JSON 본문과 WebSocket 메시지는 1MB 까지 받습니다. 더 큰 WebSocket 메시지는 연결을 `1009` 로 닫습니다.
- HTTP 본문과 WebSocket 메시지의 JSON 은 64겹까지 중첩할 수 있습니다. 넘으면 HTTP 는 `400`, WebSocket 은 JSON-RPC `-32600 Invalid Request`(id `null`)로 답하고 처리하지 않습니다. `/api/v1/agent` 는 에이전트 오류 형식(`reason_code: INVALID_PAYLOAD`, `retryable: false`)으로 답하고 서버 로그에 경고 한 줄(메서드와 경로, 본문은 적지 않음)을 남깁니다. `POST /api/v1/agent/observations:ingest` 는 이벤트마다 같은 상한을 봅니다. 넘는 이벤트만 결과에 `INVALID`(`INVALID_PAYLOAD`)로 답하고 나머지는 저장합니다. 묶음 봉투(`events` 밖)가 상한을 넘으면 묶음 전체를 거절합니다. `POST /api/v1/agent/transcripts/import` 는 JSONL 의 줄마다 같은 상한을 보고 넘는 줄 번호(`line`)를 알려 줍니다.
- JSON 을 글로 받는 도구 인자(`steps`, `trigger_conditions`, `reflection_notes`)는 모든 전송(stdio 포함)에서 그 글을 파싱한 값에 같은 상한을 봅니다. 넘으면 JSON-RPC `-32602 Invalid params` 입니다. 도구 인자는 JSON-RPC 봉투까지 5겹 안팎이라 이 상한에 닿지 않습니다.

## 파일 기반 시크릿 (File-based secrets)

운영 환경에서 API 키·토큰을 **환경 변수에 평문으로 두지 않는** 것을 권장합니다.

- **`.env`**: 로컬 개발 전용. Git에 커밋하지 말 것. `.gitignore`에 `.env`가 포함되어 있는지 확인하세요.
- **설치형 CLI**: 작업 디렉터리 `.env`는 기본으로 읽지 않습니다. 원격 주소는 `--endpoint`가 있을 때만 쓰고, `/tools`, `/api/v1/agent`, `/mcp` 에는 `MEMENTO_API_KEY`(또는 `--api-key`)만 보내고 `ADMIN_API_KEY`는 쓰지 않으며, `connect project`가 쓰는 `.cursor/mcp.json` 모드는 0600입니다.
- **파일 마운트**: Docker·systemd에서 `secrets/openai_api_key` 같은 파일을 읽고, 컨테이너/프로세스 시작 스크립트가 `export OPENAI_API_KEY="$(cat /run/secrets/openai_api_key)"` 형태로 주입합니다.
- **권한**: 시크릿 파일은 `chmod 600`, 소유자는 서비스 계정만. 로그·stderr에 값이 출력되지 않도록 스크립트를 검토하세요.
- **`MEMENTO_API_TOKENS`**: JSON 배열 전체를 파일로 두고 `MEMENTO_API_TOKENS_FILE=/run/secrets/memento_api_tokens.json`처럼 래퍼 스크립트에서 읽어 env에 설정할 수 있습니다 (공식 env 키는 `MEMENTO_API_TOKENS` — 파일 경로 env는 배포 스크립트 관례).

## Docker secrets

Docker Swarm 또는 Compose secrets로 민감 값을 이미지·compose YAML에 넣지 않습니다.

- **예시**: `docker/docker-compose.prod.secrets.example.yml` — `secrets:` 블록과 `file:` 기반 external secret 정의 (평문 API 키 없음).
- **컨테이너 내 경로**: `/run/secrets/<name>`에 마운트. `start-container.sh` 또는 entrypoint에서 해당 파일을 읽어 `OPENAI_API_KEY`, `GEMINI_API_KEY`, `MEMENTO_API_TOKENS` 등에 주입합니다.
- **볼륨과 분리**: DB 데이터 볼륨(`~/.memento/data`)과 시크릿 마운트를 혼동하지 마세요. 백업·복제 시 시크릿 파일이 포함되지 않게 합니다.

## 유출 방지 체크리스트 (Leak prevention)

| 항목 | 확인 |
|------|------|
| `.env`, `*.pem`, `*api*key*`가 git에 없음 | `git status`, `.gitignore` |
| HTTP audit JSONL에 Bearer 전체가 아닌 `key_id` 해시만 기록 | `http-audit.jsonl` 샘플 검토 |
| `TELEMETRY_STORE_QUERY_PLAINTEXT` 기본 false (recall 쿼리 전문 미저장) | env 확인 |
| 브라우저 대시보드에 API secret 미노출 | `/dashboard` 네트워크 탭 |
| `MEMENTO_HTTP_BIND_HOST` 의도적 노출 시 스코프드 토큰 필수 | 배포 체크리스트 |
| CI 로그에 `ADMIN_API_KEY` 마스킹 | workflow `secrets.*` 사용 |
| DB 백업·export에 시크릿 경로 미포함 | `npm run db:backup` 산출물 검토 |

## SQLCipher / 볼륨 암호화 (선택, 비공식)

Memento는 **공식적으로 SQLCipher 또는 디스크 암호화를 내장하지 않습니다.** 아래는 운영자가 인프라 레벨에서 적용할 때의 참고 메모입니다.

- **SQLCipher**: `better-sqlite3`를 SQLCipher 빌드로 교체하는 것은 **지원되지 않는** 커스텀 빌드 경로입니다. 시도 시 마이그레이션·네이티브 재빌드·호환성을 직접 검증해야 합니다.
- **볼륨 암호화**: LUKS, cloud provider disk encryption, encrypted NFS 등으로 `DB_PATH` 디렉터리가 위치한 볼륨을 암호화하는 방식이 일반적입니다.
- **백업**: 암호화 볼륨의 키 관리(KMS, 오프라인 키)와 `db:backup` 산출물 보관 정책을 함께 문서화하세요.
