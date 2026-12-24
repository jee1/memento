# MCP serverUseInstructions guide

When an MCP client (for example Cursor) initializes a server, the server may include an `instructions` field in `InitializeResult`. That string is **serverUseInstructions**: a short usage guide so the AI knows how to work with the server before it reads every tool schema.

## What serverUseInstructions is

In the MCP spec, `InitializeResult.instructions` is an optional string. Clients that receive it can fold it into the system prompt or session context so the model learns server conventions up front.

The difference is practical. With `instructions`, the model starts with explicit patterns—when to recall, when to remember, which types to prefer—instead of inferring everything from tool descriptions alone. Without it, the model must guess usage from names and parameter shapes, which is slower and more error-prone.

## How Memento implements it

The text is a single constant, `MEMENTO_SERVER_INSTRUCTIONS` in `packages/memento-server/src/server/mcp-instructions.ts`. All three connection paths send the same value.

| Path | Where it is sent |
|---|---|
| stdio | `InitializeResult` (earlier revisions), `server/discover` (2026-07-28) |
| HTTP `/mcp`, earlier revisions | `initialize` response |
| HTTP `/mcp`, 2026-07-28 | `server/discover` response |

It says to call `memory_injection` when a session starts and before a new task (skipping greetings and general questions), `remember` after the work, and `feedback` on memories you used, plus the core of the save format. A test caps it at 1,000 characters. The paste-in blocks in `README.md` and `README.ko.md` must carry the same text, and a test compares them.

## Usage skill (Skills over MCP, #1909)

The instructions reach every session, so they stay short. Fuller usage guidance ships as one skill through the MCP Skills extension (`io.modelcontextprotocol/skills`, SEP-2640).

- Skill: `skill://memento-usage/SKILL.md`. It says when to call `memory_injection` (a session starts, a new task arrives) or `recall`, how to write queries, and what to `remember` after the work. The text and its manifest (sha256, size) are built in one place, `packages/memento-server/src/server/mcp-skills.ts`, so stdio and HTTP serve the same bytes.
- Declaration: `capabilities.extensions["io.modelcontextprotocol/skills"]` is `{}` in the `initialize` result (earlier revisions) and the `server/discover` result (2026-07-28). The optional `directoryRead` feature is not declared.
- Methods: `skills/list`, `skills/get`, and `resources/read` for `skill://` URIs. An unknown skill or file, or any `skills/list` cursor (there is only one page), returns -32602.
- `resources/list` does not include the skill. Clients find it through `skills/list`, so the list a client without the extension sees is unchanged. `memory://` resources behave as before.
- A stdio server started with `MEMENTO_MCP_ERA=legacy` runs the older SDK v1 `Server` path, which does not declare the extension. That path stays as the fallback when something goes wrong. HTTP `/mcp` declares the extension whatever this value is.
- The content and manifest change only with a release, so `skills/list`, `skills/get`, and `resources/read` of the skill file all carry the cache hint `ttlMs` 300000 and `cacheScope` `public`.
- Clients that load it (per the extension's implementation list): the Claude apps, Claude Code 2.1.331 or later (run as `/<server>:<skill>`, approved per version), and VS Code GitHub Copilot 1.147 or later. All are public beta.
- When Claude Code does not show the skill (checked with 2.1.334 on 2026-12-03):
  - `claude -p` (headless), cloud sessions, and the Agent SDK do not load MCP skills. They never send `skills/list`. Check in an interactive session.
  - Claude Code sends `skills/list` only on connections that use revision 2026-07-28. If a stdio server does not answer `server/discover` within about 3 seconds, Claude Code connects with the older revision (2025-11-25) and skips skills. A slow first start, such as one through `npx`, can therefore lose the skill. The Claude Code docs suggest running the installed program instead of `npx` in that case.
  - To check, open an interactive session with `claude --debug mcp` and look for `Found 1 skill via skills/list` in the newest log under `~/.claude/debug/`. An older-revision connection logs `skills/list not sent` for the same server.
  - For the other requirements (supported models, sign-in method, organization settings), see "Use skills from MCP servers" in the Claude Code docs.
- What a client without the extension receives (instructions bytes, `tools/list` names and descriptions, connection results without the extension key) is pinned by `routes/mcp/skills-invariance.spec.ts`.

## Applying the pattern to other MCP servers

For `@modelcontextprotocol/sdk` servers, add `instructions` to the `Server` constructor options. For other stacks, return `instructions: string` on your `initialize` response.

## What clients do (documentation checked 2026-11-28)

The client decides whether `instructions` reaches the model. Claude Code documentation and Gemini CLI source say it does, and Codex documentation says it is read (keep the first 512 characters self-contained). Cursor documentation does not describe it. For a client that does not pass it on, paste the README block into your project instructions.

## References

- MCP spec: https://modelcontextprotocol.io/specification/ (`InitializeResult.instructions`)
- Server instructions overview: https://modelcontextprotocol.info/tags/server-instructions/
- Cursor MCP config: `~/.cursor/mcp.json` or project `.cursor/mcp.json` (Settings → Tools & MCP)
- Paste-in block: [README.md](../../../README.md)
