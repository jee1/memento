# Multi-Agent Usage Guide

## Why Agent Ownership Matters

When several AI agents share one Memento instance, they can pollute each other's memories or treat another agent's context as their own. A code-review agent, a docs agent, and a deploy agent on the same DB need separated work contexts.

Memento supports this with the `owner_id` field. Tag a memory with its owning agent when you save it, and filter to that agent when you recall.

## The owner_id Field

`owner_id` is the owner identifier on each memory item. Two states are possible.

`NULL` means no owner. Single-agent setups and older code that saved without `owner_id` land here. Legacy data is all NULL.

A string value marks a specific agent — e.g. `"agent-a"`, `"code-reviewer"`, `"user-1234"`. Choose any stable identifier you like.

## Saving Memories with an Owner (remember / remember_procedure)

Pass `owner_id` to `remember` or `remember_procedure` and that value is stored with the memory:

```json
{
  "content": "This project uses TypeScript strict mode",
  "type": "semantic",
  "owner_id": "code-reviewer"
}
```

If you omit the parameter but the MCP/HTTP layer has set `ToolContext.agentId`, that value is used automatically. If both are missing, `owner_id` is stored as NULL.

## Filtering by Owner on Recall

Pass `owner_id` to `recall` to return only that owner's memories. An array includes several owners at once:

```json
{
  "query": "TypeScript settings",
  "owner_id": "code-reviewer"
}
```

```json
{
  "query": "deployment steps",
  "owner_id": ["deploy-agent", "devops-agent"]
}
```

If you omit `owner_id`, MCP and legacy paths search across all owners. **Only HTTP `/tools/recall`, `/tools/memory_injection`, and `/tools/export`** run the owner-scope middleware. With the default `MEMENTO_OWNER_SCOPE_MODE=strict`, omitting `owner_id` auto-filters by the agent ID from the request header or environment. MCP isolates only through the `owner_id` parameter.

Each result item includes `owner_id` when `include_metadata` is `true`.

## HTTP owner scope (strict / warn / off)

HTTP programmatic APIs (`/tools/*`) can apply owner scope so one agent does not leak another's memories. This middleware applies to **HTTP `/tools` only** (design: GitHub [#664](https://github.com/jee1/memento/issues/664)).

| Environment variable | Value | Behavior |
|----------------------|-------|----------|
| `MEMENTO_OWNER_SCOPE_MODE` | `strict` (default) | If `recall` / `memory_injection` / `export` omit `owner_id` and an agent ID is present (`X-Memento-Agent-Id` or `MEMENTO_HTTP_DEFAULT_AGENT_ID`), inject that value as `owner_id`. **If no identifier → 400** |
| | `warn` | If an agent ID is present, inject `owner_id` the same way as `strict`. **Only when no identifier is present**: log a warning and allow legacy (unscoped) recall |
| | `off` | No enforcement (legacy behavior) |

### Passing the agent ID

Identifiers used on HTTP `/tools`:

1. **Request header** (recommended): `X-Memento-Agent-Id: code-reviewer`
2. **Server default**: `MEMENTO_HTTP_DEFAULT_AGENT_ID=code-reviewer` (used only when the header is absent)

Values from the header or env land on `ToolContext.agentId` and, in `strict`/`warn`, are used automatically when recall omits `owner_id`.

Send a non-ASCII agent id (such as Korean) percent-encoded (`encodeURIComponent`) in the header. The server decodes it and trims both ends, and keeps its Unicode form (NFC or NFD). With an unbound token the decoded value goes to the owner and the audit records. With a bound token the decoded value must equal the token's `agent_id` exactly, and the owner is the token's `agent_id`. Strings that look the same but differ in Unicode form, such as NFC and NFD, get 403, so send the form written in the token or leave the header out. `/mcp` and the bound-agent check decode `X-Agent-Id` by the same rule. Send ASCII ids as they are.

> `X-Agent-Id` is for MCP HTTP and audit paths. For `/tools` owner scope, use `X-Memento-Agent-Id` (plus `MEMENTO_HTTP_DEFAULT_AGENT_ID`).

### Marking the search caller (`X-Memento-Caller`)

Sending `X-Memento-Caller: hook` on an MCP HTTP (`/mcp`) `recall` or `memory_injection` request records `caller: "hook"` in the `extra_data` of the search telemetry events (`memory.search.requested`, `candidates_retrieved`, `reranked`, `selected`/`empty`/`failed`, `memory.injection.item_filtered`). A missing header, or any value other than `hook` or `model`, is counted as `caller: "model"`. The server treats two older clients that do not send it as `hook`: older directive hooks (recognized by their arguments) and an older `memento-assistant` over stdio (recognized by its client name). For that older `memento-assistant`, direct `recall()` calls also count as `hook`; upgrade to 0.1.5 or later if you need attachment text there. `extra_data.tool` records `recall` or `memory_injection`. The value never affects which memories are returned, their ranking, or the rejection-gate verdict. With `hook`, `recall` removes text read from attachments (image descriptions, transcripts, OCR, PDF text) from the returned content and only names the attachment kinds. Set it on hooks and bots that search automatically on every prompt. It is self-reported, so it is never used for authorization. `/tools` reads the same header, and stdio reads `memento/caller` in the `_meta` of the `tools/call` request. WebSocket counts as `model`. The directive recall sent by `memento hook ...` sets this header automatically.

```bash
# Prefer a MEMENTO_API_TOKENS entry with tools:invoke scope
curl -sS -X POST http://127.0.0.1:9001/tools/recall \
  -H "Authorization: Bearer $MEMENTO_API_TOKEN" \
  -H "X-Memento-Agent-Id: code-reviewer" \
  -H "Content-Type: application/json" \
  -d '{"query":"TypeScript settings","type":"semantic"}'
```

> A Bearer `ADMIN_API_KEY` is rejected since v2.0.0 (#1241). Use a token secret from `MEMENTO_API_TOKENS`.

### Binding an agent to a token (#1258)

The header is whatever the client sends, so one `tools:invoke` token can impersonate any agent by changing it. Set `agent_id` on the token entry to prevent that.

```bash
MEMENTO_API_TOKENS='[{"id":"codex","secret":"<hex>","scopes":["tools:invoke"],"agent_id":"codex"}]'
```

- Requests with this token always get `ToolContext.agentId = "codex"`; no header needed
- A different `X-Memento-Agent-Id` / `X-Agent-Id` is rejected with **403** (`AGENT_ID_MISMATCH`)
- An empty or non-string `agent_id` makes the whole token entry ignored
- Tokens without `agent_id` keep the header rules above

The strict recall filter and the audit log use this value. Owner boundaries apply only with this token binding (#1285): tools that take a memory id (`forget`, `pin`, `feedback`, `get_relations`, …) touch only that agent's memories, answer for another owner's memory exactly as for a missing one, and drop other owners' memories from neighbor/relation results. An `owner_id` or `agent_id` argument naming another agent is rejected (a nested `owner_id` or `project_id` is checked like a top-level one; a nested `agent_id` is not used). When the owner scope is `strict` or `warn`, the owner scope tools on `/tools` (`recall`, `memory_injection`, export) fill in this token's agent at the top level, so another owner given in nested arguments is not used, with no 400, and only the token's own memories are returned. `/api/v1/agent` follows the same rule: another owner's session looks missing, and operator routes spanning all agents (aggregates, operations status, provenance, promotion candidates, retention, transcript import) return 403. An agent set only by header or `MEMENTO_HTTP_DEFAULT_AGENT_ID` gets no such boundary, so set `agent_id` whenever you issue one token per agent.

Automatic session injection (session start, pre-compact) follows the same boundary. A token bound to an agent receives only its own agent's memories (private, team and public in the bound project, and private and public with no project), even when a project is bound too. A memory saved with an empty `project_id` counts as one with no project. Reading back a session's injection records (`GET /api/v1/agent/sessions/:id/injections`) filters by the same boundary, so injected own memories with no project appear among the selected and excluded items. Other agents' `team` and `public` memories in the same project, and memories with no owner (such as those written by a token bound only to a project), are not injected, so the `team` label does not widen injection for such a token. No memory is deleted, and `recall` and `memory_injection` results are unchanged. Tokens bound only to a project, and unbound tokens, still receive that project's `team` and `public` shares.

Anchor slots and core/vault memory are kept per agent. A token with a bound agent writes and reads only its own agent's slots and core/vault entries, and anchor reads show only slots that point at memories inside the token's scope. Unbound tokens and stdio keep using the requested agent and the operator's `default` slot.

### Binding a project to a token (#1094)

The project header is client-provided. Set `project_id` on the token entry to lock requests to a fixed project boundary.

```bash
MEMENTO_API_TOKENS='[{"id":"memento-dev","secret":"<hex>","scopes":["tools:invoke"],"project_id":"memento"}]'
```

- Requests with this token always set `ToolContext.projectId` and `boundProjectId` to `"memento"`; no header needed
- A conflicting `X-Memento-Project-Id` or `X-Project-Id` is rejected with **403** (`PROJECT_ID_MISMATCH`)
- Tool dispatch with a conflicting `project_id` parameter is rejected; omitting `project_id` injects the bound project by default
- Tokens without `project_id` keep the header-based behavior
- A token bound only to a `project_id` (no agent) does not use anchor slots or core/vault memory, which are kept per agent and have no project. Reads answer as if empty and writes are rejected (-32003)
- A token bound only to a `project_id` (no agent) has no owner. Write tools (remember, feedback, forget, and so on) answer 400 when given `owner_id` or `agent_id` (owner and project values in nested arguments are checked like top-level ones). Memories, telemetry, and audit records this token creates have no owner and no agent, and the `X-Memento-Agent-Id` header is not used as the owner. The `owner_id` filter of read tools still works. The `/tools` owner scope does not add the header agent as a filter for this token (the bound project is the scope). Existing memories stored under another owner cannot be updated by `memory_id`. The answer is the same as for a missing memory (`memory_id를 찾을 수 없습니다`). Such memories can still be read and forgotten; to change one, store a new memory or update it with an unbound token. Writes on `/api/v1/agent` (sessions, events, personal knowledge persistence) follow the same rule: `owner_id` in the body, `scope`, or `events[].scope` answers 403, and sessions and records this token creates have no owner. Session injection (session start, pre-compact) for this token also picks the memories without an owner that it stored, inside the bound project. A memory saved with an empty `owner_id` counts as one without an owner, so such a memory with no project is left out of the injection of a session without an owner, like any memory with no owner and no project (rows of the same session, process or project, and `recall` results, are unchanged). Writes to a session that was started with an owner before the upgrade answer 409 (403 when you send the owner). Reads and DELETE on that session still work. Close it with `DELETE /api/v1/agent/sessions/:id` and start a new one. Leave `MEMENTO_OWNER_ID` empty in the adapter. Installs with `MEMENTO_PROJECT_SCOPE_ENABLED=false` do not apply this rule

### Legacy NULL-data opt-out

If the DB still has many `owner_id = NULL` rows and HTTP recall must keep **unscoped global search**:

- Short term: `MEMENTO_OWNER_SCOPE_MODE=warn` — when no agent ID is present, warn and keep unscoped recall (if an ID is present, injection still happens)
- Full off: `MEMENTO_OWNER_SCOPE_MODE=off`

In `strict`/`warn`, NULL-owned memories are **not** included in an agent-scoped recall. To keep sharing that data, migrate `owner_id` values or use the opt-out above.

## Setting context.agentId Automatically

HTTP `/tools` reads `X-Memento-Agent-Id` (case-insensitive) or `MEMENTO_HTTP_DEFAULT_AGENT_ID` into `ToolContext.agentId`. MCP stdio keeps whatever the client/adapter sets on `context.agentId` and does not run the owner-scope middleware (isolation is via the `owner_id` parameter only).

For how this ties into HTTP owner scope, see **HTTP owner scope** above.

## Default project (X-Memento-Project-Id, #1270)

HTTP `/mcp` and `/tools` read the `X-Memento-Project-Id` request header (max 200 characters; blank-only values are ignored) into `ToolContext.projectId`. `remember` uses it as the default `project_id` only on **new saves** when the `project_id` argument is omitted. An explicit `project_id` argument always wins. Updates via `memory_id` or `update_mode` do not apply the header (so existing rows with `project_id` NULL can still be updated). `recall` and `memory_injection` filters are unchanged — without `project_id` they still search all projects. With no header, behavior is unchanged.

Claude Code example (per-repo local scope, not committed):

```bash
claude mcp add --scope local --transport http memento http://localhost:9001/mcp \
  --header "X-API-Key: <key>" --header "X-Memento-Project-Id: memento"
```

Run `memento connect project` inside a repository to write this header to the Claude Code (local scope), Codex (`.codex/config.toml`) and Cursor (`.cursor/mcp.json`) configs at once. The project name comes from `--project-id`, then `MEMENTO_PROJECT_ID`, then the repository folder name. URL and API key are copied from each client's global memento config; a client with no global config is reported as `skipped`. Repo files hold the API key, so they are added to `.git/info/exclude` unless git already ignores them. `--dry-run` writes nothing. Non-ASCII names (for example Korean) are written percent-encoded. The server decodes them, normalizes to NFC and applies the 200-character limit to the decoded value. If you write the header by hand, percent-encode non-ASCII names.
If `.cursor/mcp.json` or `.codex/config.toml` is already tracked by git, it is reported as `skipped` and left untouched so an API token is not staged for commit.

```bash
cd ~/git/my-repo && memento connect project            # project_id = my-repo
memento connect project --project-id memento --dry-run
```

## Project brief (include_project_brief, #1271)

The brief is the reference document an AI reads when it picks up a project from another AI. It is not a separate table: it is a **semantic** memory with a `project_id` and the tag `project-brief` (other types are ignored even with the tag). If a project has several such rows, the one with the latest `created_at` is current.

- **Write**: `remember(type: "semantic", tags: ["project-brief"], project_id: "<project>", content: "<plan, decisions, next steps>")` — `project_id` may be omitted when the header is set
- **Update**: `remember(memory_id, update_mode: "replace", expected_version, project_id, ...)` — returns `memory_version_conflict` (409) if another AI changed it first. Updates ignore the header, so pass `project_id` explicitly
- **Inject**: `memory_injection(include_project_brief: true)` puts the full brief first inside the stored-material fence regardless of the query and adds `project_brief: { memory_id, project_id, version, included }`. The brief does not count against `token_budget`. Default (`false`) calls only add a one-line pointer when a brief exists
- The project comes from the `project_id` argument, then `X-Memento-Project-Id`. Search filters are unaffected, and calls with no known project return the same result as before. With `owner_id`, only that owner's brief is used

Injecting the full brief every turn repeats the same document each turn, so use `true` only at session start and right after compaction. Clients with hooks (Claude Code `SessionStart`, Codex `SessionStart`) ask for the `true` call from that hook; clients without hooks rely on the tool description.

## Orchestration template (#673)

Reference layout for several reader agents plus a **single writer**:

- [`apps/multi-agent-orchestration/README.md`](../../../apps/multi-agent-orchestration/README.md)
- GitHub [#673](https://github.com/jee1/memento/issues/673) — orchestration template

For owner scope and writer-isolation design, see [#664](https://github.com/jee1/memento/issues/664).

## Backward Compatibility

The `owner_id` feature is fully backward compatible for MCP and older call paths. Existing data keeps `owner_id = NULL`, and code that never passes `owner_id` keeps working as before. Multi-agent isolation activates only when `owner_id` values are used.

> **HTTP note:** The compatibility story above is for MCP / legacy paths. HTTP `/tools/recall`, `/tools/memory_injection`, and `/tools/export` default to `MEMENTO_OWNER_SCOPE_MODE=strict`, so omitting `owner_id` auto-filters by agent ID (or returns 400) and NULL-owned rows may not appear in scoped results. For unscoped recall, use `warn`/`off` or the legacy NULL opt-out section above.
