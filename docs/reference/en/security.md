# Security Notes

The HTTP admin server uses **several trust surfaces at once**: cookie sessions for browser dashboards (signed in with `ADMIN_API_KEY`) and scoped `MEMENTO_API_TOKENS` tokens for programmatic MCP and quality endpoints. Before exposing Memento beyond loopback, decide which routes must be reachable and configure tokens and bind addresses accordingly.

## Production dependency audit (#756 / #909 / #942)

- **CI gate**: `.github/workflows/security-check.yml` runs two lanes. (1) Production — `node scripts/check-production-audit-fixable.mjs` (`npm audit --omit=dev`), **fails if any fixable High/Moderate/Critical** remains. (2) Full tree (#909) — the same script with `--include-dev`, failing only on **High/Critical fixable within wanted ranges** (findings that need a semver-major bump are excluded). A following `npm audit summary` step records the complete result in the job summary.
- **Policy**: resolve only within wanted (minor/patch) ranges. Do not use `npm audit fix --force` or `overrides` to yank the ML stack (`AGENTS.md` wanted-only deps).
- **Accepted allowlist (#942)**: the gate’s source of truth is `security/accepted-audit.json`. Upstream-blocked (unfixable) findings missing from that list fail Security Check. `scripts/lib/accepted-audit-allowlist.spec.ts` enforces set equality between the allowlist and the Upstream-blocked table below, so new acceptances must update **the table and the JSON in the same PR**. A High that is major-only in the full-tree lane also requires an allowlist entry — it does not auto-pass.
- **Upstream-blocked (accepted risk, no force-override)** — remeasured 2026-11-18:

| Package path | Advisory / notes | Why blocked | Tracking |
|--------------|------------------|-------------|----------|
| `picomatch` | [GHSA-fc5q-39xc-vjpf](https://github.com/advisories/GHSA-fc5q-39xc-vjpf) (High), dev only. `tinyglobby`, `fdir`, `vite`, `vitest`, `@vitest/coverage-v8` and `@typescript-eslint/*` are flagged only through this cause and are not listed separately (an advisory of their own would be unlisted, so the gate blocks it) | No patched release (advisory range `<=4.0.7`, npm latest is 4.0.7). Not in the production tree (`--omit=dev`) | #1764 |

- **High-severity ledger, 8 findings (#909)** — measured 2026-09-16 (`npm audit`: 0 high / 3 moderate; `--omit=dev`: 0 high):

| Package (path) | Advisory | Action or acceptance rationale | Re-review trigger |
|----------------|----------|--------------------------------|-------------------|
| `@huggingface/transformers` (direct, prod) | Aggregate node — via `onnxruntime-node` and `sharp` | **Fixed (verified)** — lockfile `4.3.0` (wanted bump within `^4.2.0`, #989) | On new advisories |
| `adm-zip` ← `onnxruntime-node` ← `@huggingface/transformers` (prod) | [GHSA-xcpc-8h2w-3j85](https://github.com/advisories/GHSA-xcpc-8h2w-3j85) (High), [GHSA-vwc7-r8mq-g2x9](https://github.com/advisories/GHSA-vwc7-r8mq-g2x9) (Moderate) | **Fixed (verified)** — transitive `adm-zip@0.6.1` via `onnxruntime-node@1.30.0` (#989) | On new advisories |
| `onnxruntime-node` ← `@huggingface/transformers` (prod) | Via `adm-zip` (no advisory of its own) | **Fixed (verified)** — lockfile `onnxruntime-node@1.30.0` via `@huggingface/transformers@4.3.0` (#989) | On new advisories |
| `sharp` (← `@huggingface/transformers`, prod) | [GHSA-f88m-g3jw-g9cj](https://github.com/advisories/GHSA-f88m-g3jw-g9cj) (libvips, needs `sharp>=0.35`), [GHSA-rgj7-g3m4-5g8c](https://github.com/advisories/GHSA-rgj7-g3m4-5g8c) (libheif, needs `sharp>=0.35.4`) | **Fixed (verified)** — lockfile `0.35.4` via `@huggingface/transformers@4.3.0` (#989); removed root direct dependency (#993) | On sharp major bumps |
| `brace-expansion` (dev — eslint / minimatch / glob / rimraf / test-exclude, 6 nodes) | [GHSA-3jxr-9vmj-r5cp](https://github.com/advisories/GHSA-3jxr-9vmj-r5cp), [GHSA-mh99-v99m-4gvg](https://github.com/advisories/GHSA-mh99-v99m-4gvg), [GHSA-rgw5-rvv9-x895](https://github.com/advisories/GHSA-rgw5-rvv9-x895) (all High, ReDoS / OOM DoS) | **Fixed (verified)** — lockfile-only bump: `1.1.15→1.1.18`, `2.1.1→2.1.4`, `5.0.6→5.0.9` | New advisories; the dev lane now watches it |
| `js-yaml@4.3.0` (dev — `eslint@8.57.1` → `@eslint/eslintrc@2.1.4`) | [GHSA-5p4m-2wfm-xmqj](https://github.com/advisories/GHSA-5p4m-2wfm-xmqj) (High, quadratic CPU in `!!omap`), [GHSA-2883-xcg3-v3hh](https://github.com/advisories/GHSA-2883-xcg3-v3hh) (High, `maxTotalMergeKeys` bypass) | **Fixed (verified)** — lockfile bump `4.3.0→4.3.2` | eslint 8 is EOL; the eslint 10 major is a separate issue |
| `nanoid@3.3.15` (dev — `vitest` → `vite` → `postcss`) | [GHSA-28wg-ghj8-5hjv](https://github.com/advisories/GHSA-28wg-ghj8-5hjv), [GHSA-2v37-7h3g-55p8](https://github.com/advisories/GHSA-2v37-7h3g-55p8) (High, infinite-loop DoS) | **Fixed (verified)** — lockfile bump `3.3.15→3.3.18` | Re-verify together with the `postcss` bump |
| `postcss@8.5.15` (dev — `vitest@3.2.7` → `vite@7.3.6`) | [GHSA-r28c-9q8g-f849](https://github.com/advisories/GHSA-r28c-9q8g-f849) (High, sourceMappingURL path traversal), [GHSA-fxqj-rqcc-2cmp](https://github.com/advisories/GHSA-fxqj-rqcc-2cmp) (Moderate, incomplete fix) | **Fixed (verified)** — lockfile bump `8.5.15→8.5.28` | Re-verify on vite/vitest upgrades |

- **Vitest development advisories resolved**: `vitest`, `@vitest/mocker`, and `@vitest/coverage-v8` were updated to `4.1.12` to fix [manual mock code injection](https://github.com/advisories/GHSA-qxg6-89mg-rqv8) and [Windows path traversal](https://github.com/advisories/GHSA-xp26-3454-mjgp). Both advisories concern the public mocker/interceptor plugins' WebSocket handlers; ordinary Node test runs do not register these handlers. The dev gate blocks High/Critical findings; Moderate fixes within minor/patch ranges are handled through dependency maintenance.
- **CI**: the `Full npm audit (dev included)` step (`--include-dev`) blocks High/Critical findings fixable within wanted ranges, and the `npm audit summary` step writes the full list to the job summary, so dev findings cannot pile up unseen again.
- **Exploitability**: these transitives load on the local embedding (`minilm`) path. Exposure is limited when ZIP/image inputs are untrusted. New fixable High/Moderate still fail CI.

## HTTP API authentication and authorization

- **Current state**: The HTTP server uses a **split trust model**. `/auth/session` starts the cookie-backed browser-session flow. `/admin/*` and `/api/*` require that browser session. Programmatic routes use scoped tokens as follows:
  - `/tools/*`, `/mcp`, `/messages`, `/api/v1/agent` — **`tools:invoke` scope** token, or a token split into `tools:read` and `tools:write` as below (`Authorization: Bearer` or `X-API-Key`)
  - A token split into `tools:read` and `tools:write` instead of `tools:invoke` needs the scope each tool and each `/api/v1/agent` route declares: `tools:read` when it returns stored data, `tools:write` when it changes or deletes data, both when it does both. A write route that would also return memory text (an injection) leaves that text out for a token without read scope, adds `injection_withheld: "read_scope"`, and returns only the session id and status.
  - `/api/v1/quality/*`, `/api/v1/maintenance/*`, `/api/v1/audit/*` — **`admin:destructive` scope** token (programmatic admin APIs)
- **Scoped tokens (`MEMENTO_API_TOKENS`)**: Configure multiple keys as a JSON array. Each entry's `secret` must be at least 32 characters (shorter entries are logged as a warning and ignored). Example:
  ```json
  [
    { "id": "agent-tools", "secret": "<hex>", "scopes": ["tools:invoke"] },
    { "id": "ops-admin", "secret": "<hex>", "scopes": ["admin:destructive", "tools:invoke"] }
  ]
  ```
  A token with only `tools:invoke` gets **403 Forbidden** on quality APIs.
- **Per-token agent identity (`agent_id`, #1258)**: With `"agent_id": "codex"` on a token entry, every request using that token acts as agent `codex`, and a different `X-Memento-Agent-Id` / `X-Agent-Id` gets 403. Without it the header is trusted as-is (spoofable). Set it when you issue one token per agent. See the [multi-agent guide](../../guides/en/multi-agent-usage.md).
- **Global tools for bound tokens**: a token with a bound `agent_id` cannot call `introspection_heal`, `cleanup_memory`, or `migrate_embeddings` (they act on the whole database; 403), and its WebSocket `anchor_map_updates` subscription is pinned to its own agent. Even with the `admin:destructive` scope, a bound token gets 403 on `/api/v1/quality/*`, `/api/v1/maintenance/*`, and `/api/v1/audit/*`, and `wipe_memory` erases only memories inside its own owner (and its bound project, if any). An id outside that scope answers like a missing id. Run these with an operator token that has no bound agent.
- **What `wipe_memory` erases and what it keeps**: it erases the memory row and the rows that belong to it (embeddings and vector index, relations, links, tags, feedback, content history, review and supersede candidates, FTS index). Agent promotion candidates that became the memory (`memory_id`), that point at it as a merge target (`merge_target_memory_id`), or that sit in a session of the memory's scope (type, owner, project, process) with the same normalized text (whitespace collapsed, lower case) as the memory or those two kinds of rows get their content blanked, and a still pending one is closed as `rejected` (`memory_wiped`). An approved candidate that already became another memory with the same text, and that memory, are left alone (wipe removes only the ids it was given). The row and its fingerprint stay so the same candidate is not made again. `zero_fill` (on by default) overwrites the content, tags, FTS index terms, and vector bytes as they are at wipe time, then runs a TRUNCATE WAL checkpoint. If the response's `wal_checkpoint` is not `complete` (`busy`, `failed`, `skipped`), the WAL is cleared only at the next TRUNCATE checkpoint. Pages freed earlier without `secure_delete`, such as old versions of edited content or content history removed before, are not overwritten; an operator runs `VACUUM` to remove them. Two things are kept. Audit records (`audit_log`, `memory_forgetting_event`, `memory_supersede_event`, `procedural_execution_evidence`) keep the wiped memory's id and hashes, not its content. The agent observation records a memory was made from (`agent_observation.payload_json`, the raw user prompts and tool results) are not wiped. Remove them by deleting the session (`DELETE /api/v1/agent/sessions/:id`, which also deletes its observations and candidates) or by retention: the retention period is set when an observation is received (`MEMENTO_AGENT_OBSERVATION_RETENTION_DAYS`, default 30, 1 to 90), and expired payloads are cleared when an operator calls `POST /api/v1/agent/retention:enforce`.
- The same restriction applies to `get_introspection_summary`, `forgetting_stats`, and `performance_stats`, which report statistics and ids across all owners.
- **Procedural updates and comparisons**: workflow/skill update targets stay within the effective owner and project. Bound callers receive only their own active memories in recall version comparisons and chains; unbound operator and stdio comparison scope is preserved.
- The same restriction applies to local search and relation extraction: a bound token cannot access or link across other owners' memory ids in `search_local` nested `predecessor_ids` or `extract_relations`.
- A token bound only to a `project_id` (`MEMENTO_PROJECT_SCOPE_ENABLED`, #1094) gets the same 403 on these global tools, on `/api/v1/quality/*`, `/api/v1/maintenance/*`, and `/api/v1/audit/*`, and on the `/api/v1/agent` operator routes (aggregates, retention, promotion approval, and so on). On `/api/v1/agent` its `project_id` is pinned to the bound project, and another project's session answers 404. Anchor slots and core/vault memory are kept per agent only, so this token does not use them: reads answer as if empty and writes are rejected with -32003. This token has no owner: write tools answer 400 when given `owner_id` or `agent_id`, the `/api/v1/agent` write routes (sessions, events, personal knowledge persistence) answer 403 for the same values, and the memories, telemetry, and audit records it creates have no owner and no agent (the `X-Memento-Agent-Id` header is not used as the owner). The `/tools` owner scope below does not apply to this token either. Writes to a session that was started with an owner before the upgrade answer 409 (403 when you send the owner). Reads and DELETE on that session still work. Close it with `DELETE /api/v1/agent/sessions/:id` and start a new one. Leave `MEMENTO_OWNER_ID` empty in the adapter.
- **Per-agent stores**: a token with a bound agent writes and reads anchor slots and core/vault memory only in that agent's slot. Unbound operator tokens and stdio use the operator's `default` slot. Before this behavior, core/vault writes from bound tokens were stored in the default slot. Operators who have used tokens with a bound agent should review the default slot entries and clean up any they do not recognize (read-only): `sqlite3 -readonly "${DB_PATH:-$HOME/.memento/memory.db}" "SELECT 'core', key, updated_at FROM core_memory WHERE agent_id = 'default' UNION ALL SELECT 'vault', key, created_at FROM knowledge_vault WHERE agent_id = 'default' AND deleted_at IS NULL ORDER BY 3 DESC"`
- **`ADMIN_API_KEY`**: The browser dashboard `/auth/session` sign-in key. Since v2.0.0 (#1241) it no longer authenticates programmatic surfaces. With only this key and no `MEMENTO_API_TOKENS`, programmatic surfaces return 401 and startup logs an error. Use a random value of at least 32 characters (`openssl rand -hex 32`). If the key is shorter than 32 characters or looks like an environment variable name (SCREAMING_SNAKE_CASE that starts with a letter, e.g. `FOO_BAR`), a loopback bind starts with a warning, and a non-loopback bind (`0.0.0.0`, `::`, a LAN address) refuses to start, even with `MEMENTO_API_TOKENS` or `MEMENTO_ALLOW_INSECURE_HTTP_ADMIN` set. A Docker deployment refuses to start even when it is published only on 127.0.0.1, because the container binds `0.0.0.0` inside.
- **Recommended use**: Unless you have a clear reason not to, keep the HTTP server on **loopback or an internal network**. Open the browser dashboard/graph same-origin with the server so the session cookie is not shared across origins.
- **Production**: Use scoped tokens for programmatic access, and keep `MEMENTO_HTTP_BIND_HOST` on loopback unless you intentionally expose the server.
- **Remote access**: memento does not implement OAuth. For access from other machines, put it behind a TLS reverse proxy or tunnel and authenticate with scoped tokens — see the [remote MCP access guide (Korean)](../../guides/ko/remote-mcp-access.md) and [ADR #1343](../../adr/2026-10-13-issue-1343-remote-mcp-auth.md).
- **Browser secret handling**: The server does **not** deliver API secrets to browser assets. Operators sign in through `/auth/session`, which exchanges the typed key for an HTTP-only session cookie. `/dashboard` is the recommended entry point, and opening `/graph` directly now offers the same session-backed sign-in/re-auth path. The graph UI requires a browser session before the graph surface unlocks. Neither page bootstraps the key into JavaScript.
- **CORS**: Restrict allowed origins with `CORS_ALLOWED_ORIGINS`. If empty, cross-origin requests are not allowed.

## Multi-agent owner scope (HTTP)

- **`/tools/recall`, `/tools/memory_injection`, and `/tools/export`**: Default `MEMENTO_OWNER_SCOPE_MODE=strict` — when `owner_id` is omitted, filter with `X-Memento-Agent-Id` or `MEMENTO_HTTP_DEFAULT_AGENT_ID`. Missing identity → **400**.
- **Legacy opt-out**: To allow global HTTP recall of `owner_id = NULL` rows, relax with `MEMENTO_OWNER_SCOPE_MODE=warn` (warn only) or `off` (no enforcement). Details: [`docs/guides/en/multi-agent-usage.md`](../../guides/en/multi-agent-usage.md).

## HTTP programmatic audit log (JSONL + hash chain)

- **Scope**: Programmatic calls on `/tools/*`, `/api/v1/agent/*`, `/api/v1/quality/*`, `/api/v1/maintenance/*`, `/api/v1/audit/*`, and protected MCP HTTP paths (`/mcp`, `/messages`) are written to JSONL and a SQLite hash chain. MCP stdio tool dispatch is also written to the SQLite chain.
- **Default path**: If `MEMENTO_HTTP_AUDIT_LOG_PATH` is unset, `http-audit.jsonl` next to the DB file (`{dirname(DB_PATH)}/http-audit.jsonl`).
- **JSONL field contract**: `{ ts, key_id, route, tool, owner_id, agent_id, latency_ms, status }`. SQLite `audit_log` adds `transport`, `action`, `target_uri`, evidence/coverage state, `previous_hash`, and `current_hash`. Raw credentials, arguments, outputs, and memory content are not recorded. For calls with a bound token, the owner part of `target_uri` is the same value as the row's `owner_id` (`default` when there is no owner). For unbound calls, the tool audit row records the owner of the arguments the handler received (nested arguments flattened), while the HTTP audit row of the same request records the top-level owner of the body, so the two rows can differ. For requests refused after the token is verified (scope, agent, or project mismatch), the actor of the audit row is that token's id.
- **key_id**: Prefers `req.programmaticAuth.keyId` (future API-key table, #662); otherwise a 12-character SHA-256 prefix of the Bearer/X-API-Key credential; nonstandard `Authorization` → `legacy-key`; browser session cookie → `session`; else `anonymous`.
- **Policy**: JSONL stays `MEMENTO_HTTP_AUDIT_MODE=best-effort`. The SQLite chain defaults to `MEMENTO_AUDIT_MODE=best-effort`; in `strict`, `delete`/`admin` without actor/table coverage is rejected before execution. `auth_denied` already means 401/403; an incomplete record may still be written when possible.
- **owner_id / agent_id**: Best-effort from request body `owner_id`/`agent_id`, headers `X-Memento-Agent-Id`/`X-Agent-Id`, and ToolContext (`agentId`).
- **Query and retention**: `/api/v1/audit/entries` and `/api/v1/audit/export` require `admin:destructive` scope. The append-only chain has no automatic purge — use DB backups and verified export archives. See [Hash-Chained Audit Log](./audit-log.md) for evidence and retention policy.

## HTTP rate limit

- **Buckets**: `/tools/*`, MCP HTTP (`/mcp`/`/messages`), `/api/v1/agent/*`, `/admin/*` reads, and `/admin/*` writes each have **separate** limits (`express-rate-limit`, fixed 15-minute window). Admin reads are `GET`/`HEAD`/`OPTIONS`; every other method counts as a write (#1158).
- **Defaults**: tools 100 / 15 min, mcp 1500 / 15 min (3× the ~480 per-key production peak), agent 600 / 15 min, admin reads 300 / 15 min, admin writes 30 / 15 min. One dashboard page view fans out over many `/admin/*` reads, so reads must not share the write budget — otherwise browsing exhausts it and the operator can no longer trigger a job.
- **Environment**: `MEMENTO_HTTP_RATE_LIMIT_TOOLS`, `MEMENTO_HTTP_RATE_LIMIT_MCP`, `MEMENTO_HTTP_RATE_LIMIT_AGENT`, `MEMENTO_HTTP_RATE_LIMIT_ADMIN_READ`, `MEMENTO_HTTP_RATE_LIMIT_ADMIN` (integer max requests per window). Disabled when `MEMENTO_HTTP_RATE_LIMIT_DISABLED=1` or `NODE_ENV=test`.
- **429**: On exceed, returns `429 Too Many Requests` with a `Retry-After` header (seconds).
- **Failed-auth limit**: 401 responses on `/tools`, `/auth`, `/admin`, `/api`, `/mcp`, and `/messages` are counted per IP. Past 100 per 15 min (`MEMENTO_HTTP_RATE_LIMIT_AUTH_FAILURES`), that IP gets 429 until the window ends, even with a valid credential. Behind a proxy, set `MEMENTO_TRUST_PROXY` so clients are counted separately.
- Bucket limiters run after authentication and key only on a verified token id or dashboard session. An unverified credential or cookie cannot open a fresh budget. `/api/v1/quality`, `/api/v1/maintenance`, and `/api/v1/audit` now use the admin read/write buckets.
- **Key (whose budget is it)**: `express-rate-limit` keys on `req.ip` alone, so behind Docker port publishing or a reverse proxy every browser, tab, device and script shared **one counter** (#1161). The key is now resolved as **API key (hashed `Authorization: Bearer` / `X-API-Key`) → dashboard session id hash → IP**. Different sessions get independent budgets; tabs of the same session share one. Credentials and session ids are hashed, never stored verbatim.
- **`MEMENTO_TRUST_PROXY`**: only unauthenticated requests fall back to the IP, so behind a proxy that share collapses into the proxy's single IP unless this is set. It is **unset by default**, and while unset `X-Forwarded-For` is **ignored** — trusting the header would let anyone forge it to rotate their key and bypass the limit. Accepted values match Express `trust proxy`: hop count (`1`), `loopback`/`linklocal`/`uniquelocal`, a comma-separated IP/CIDR list, `true`/`false`. `true` trusts every header, so it logs a warning and is not recommended. Unparseable values are ignored with a warning (headers stay untrusted).

## Request body limits

- HTTP JSON bodies and WebSocket messages are accepted up to 1MB. A larger WebSocket message closes the connection with `1009`.
- JSON in HTTP bodies and WebSocket messages may nest up to 64 levels. Deeper input gets `400` over HTTP and a JSON-RPC `-32600 Invalid Request` (id `null`) over WebSocket, and is not processed. `/api/v1/agent` answers in the agent error format (`reason_code: INVALID_PAYLOAD`, `retryable: false`) and logs one warning line on the server (method and path, never the body). `POST /api/v1/agent/observations:ingest` applies the limit to each event: only the deeper events get `INVALID` (`INVALID_PAYLOAD`) in the results and the rest are stored. A batch envelope (outside `events`) deeper than the limit refuses the whole batch. `POST /api/v1/agent/transcripts/import` applies the same limit to each JSONL line and reports the offending `line`.
- Tool arguments that carry JSON as text (`steps`, `trigger_conditions`, `reflection_notes`) get the same limit after parsing that text, on every transport, stdio included. Deeper text gets JSON-RPC `-32602 Invalid params`. Tool arguments, JSON-RPC envelope included, nest about 5 levels, well inside the limit.

## File-based secrets

In production, prefer **not** putting API keys and tokens as plaintext environment variables.

- **`.env`**: Local development only. Do not commit it. Confirm `.env` is in `.gitignore`.
- **Installed CLI**: It does not load a working-directory `.env` by default. A remote endpoint is used only with `--endpoint`, `ADMIN_API_KEY` is not sent to a non-loopback host, and `connect project` writes `.cursor/mcp.json` as mode 0600. Sending `ADMIN_API_KEY` when `MEMENTO_API_KEY` is absent is deprecated and will be removed in 3.0.
- **File mounts**: In Docker/systemd, read files such as `secrets/openai_api_key` and inject via start scripts, e.g. `export OPENAI_API_KEY="$(cat /run/secrets/openai_api_key)"`.
- **Permissions**: Secret files should be `chmod 600`, owned by the service account only. Review scripts so values never print to logs or stderr.
- **`MEMENTO_API_TOKENS`**: You can keep the full JSON array in a file and have a wrapper set `MEMENTO_API_TOKENS` from it (e.g. `MEMENTO_API_TOKENS_FILE=/run/secrets/memento_api_tokens.json` as a deploy convention — the official env key remains `MEMENTO_API_TOKENS`).

## Docker secrets

Use Docker Swarm or Compose secrets so sensitive values are not baked into images or compose YAML.

- **Example**: `docker/docker-compose.prod.secrets.example.yml` — `secrets:` with `file:`-based external secrets (no plaintext API keys).
- **In-container path**: Mounted at `/run/secrets/<name>`. `start-container.sh` or the entrypoint reads those files into `OPENAI_API_KEY`, `GEMINI_API_KEY`, `MEMENTO_API_TOKENS`, etc.
- **Separate from volumes**: Do not confuse the DB data volume (`~/.memento/data`) with secret mounts. Backups and replicas must not include secret files.

## Leak prevention checklist

| Item | Check |
|------|-------|
| No `.env`, `*.pem`, or `*api*key*` in git | `git status`, `.gitignore` |
| HTTP audit JSONL stores hashed `key_id`, not full Bearer tokens | Sample `http-audit.jsonl` |
| `TELEMETRY_STORE_QUERY_PLAINTEXT` defaults to false (no full recall query text) | env |
| No API secret exposed to the browser dashboard | `/dashboard` network tab |
| Scoped tokens required when intentionally exposing via `MEMENTO_HTTP_BIND_HOST` | Deploy checklist |
| `ADMIN_API_KEY` masked in CI logs | workflow `secrets.*` |
| DB backups/exports exclude secret paths | `npm run db:backup` artifacts |

## SQLCipher / volume encryption (optional, unofficial)

Memento does **not** ship SQLCipher or disk encryption. The notes below are for operators applying encryption at the infrastructure layer.

- **SQLCipher**: Replacing `better-sqlite3` with a SQLCipher build is an **unsupported** custom path. You must validate migrations, native rebuilds, and compatibility yourself.
- **Volume encryption**: Encrypt the volume that holds `DB_PATH` with LUKS, cloud disk encryption, or encrypted NFS.
- **Backups**: Document key management (KMS, offline keys) together with retention of `db:backup` artifacts.
