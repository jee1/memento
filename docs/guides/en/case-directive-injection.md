# Case Directive Injection Guide

When you keep agent directives in one file, the file keeps growing. A hook that injects only the head of the file silently drops the rest, and deleting directives brings old mistakes back. Case directive injection stores each directive as a `case` memory and injects only the relevant ones for each prompt. The injected size stays fixed as directives grow.

Korean documentation: [case-directive-injection.md (KO)](../ko/case-directive-injection.md). Design background: [ADR](../../adr/2026-10-25-issue-1486-case-directive-injection.md).

## How it works

1. When the host submits a prompt, the hook runs `memento hook claude-code`, `memento hook codex`, or `memento hook cursor`.
2. The hook picks up to 15 candidates from the first 500 characters of the prompt (after removing the bundles configured in `MEMENTO_DIRECTIVES_STRIP_BLOCKS`, if any). Candidates come from memento server `case` memories or from the `MEMENTO_DIRECTIVES_CASES_DIR` markdown folder.
   Background task notifications (prompts starting with `<task-notification>`) and prompts without a topic ("go on", "ok", a link only, a pasted log only) skip candidate lookup. A prompt has a topic when it has an issue number, a file or path, or an identifier, or at least two words left after greetings and filler words are dropped. No LLM is called, and UUIDs and hash fragments do not count as words. Pinned directives and the log line still apply. A bundle a tool adds around the human text (a notice, a forwarded-mail frame, an image placeholder) can be removed with `MEMENTO_DIRECTIVES_STRIP_BLOCKS`, and the lookup then uses the text that is left. Only a prompt with nothing left is skipped. The log line records why a lookup was skipped in `case_search` (`searched`, `skipped:no-topic`, `skipped:task-notification`, `skipped:skip-prefix`, `skipped:bundle-only`).
3. It skips cases longer than 300 characters and cases already injected in this session. It then takes the rest in rank order, up to 5 cases and 4,500 bytes of case text.
4. If a pinned directives file exists, its text goes first.
5. In `live` mode the hook returns host-shaped stdout. Claude Code and Codex use `hookSpecificOutput.additionalContext`. Cursor (`beforeSubmitPrompt`) uses `additional_context` plus `continue: true`. In `shadow` mode it returns nothing and only writes the log.
6. On Claude Code and Codex `PreCompact`, the hook resets the session's dedup record so directives lost to compaction can be injected again.

If no candidate source is available or recall takes longer than 1.5 seconds, the output is empty and the log gets one `fallback:true` line. The hook always exits 0 and never blocks the host. All three hosts share the same selection, dedup, and log contract; only the stdout wrapper differs.

The relevance floor is `DIRECTIVE_POLICY.minFinalScore`, `0.5 − 0.10·ln2/10` (≈ 0.4931). The fusion score lost its constant usage term (0.10·ln2/10) in #1694, so the initial `0.5` moved down by the same amount and every candidate keeps the same selection. Only candidates with a finite numeric `final_score` at or above this value are eligible. Missing or invalid scores are excluded. Session deduplication and the 300-character, 5-case, and 4,500-byte limits still apply.

The existing 61 shadow log lines (51 cases) contained no scores, so this initial floor (not a measured value) could not be calibrated from their distribution. New logs include `candidates[{id, final_score}]` for all valid candidates, including those below the floor, to support later calibration.

## Requirements

You only need one of these paths:

- **Markdown folder (no server; starter path):** see «Markdown folder without a server» below.
- **memento server:** a running HTTP server (`~/.memento/server.json`) and an API token from `MEMENTO_API_TOKENS` passed as `MEMENTO_API_KEY`.

Shared: a globally installed memento CLI. Do not use `npx` in the hook: a cold start takes tens of seconds.

## Markdown folder without a server

Use a folder of directive files with the same injection and log contract, and no running server.

1. Create a folder, for example `mkdir -p ~/memento-cases`.
2. Add `.md` files. **One line = one case.** `#` headings and blank lines are ignored. A leading YAML frontmatter block (`---`) is ignored too.

```text
# git.md
risk:low PRs merge after CI passes
Ask the user before merging medium/high risk PRs
```

3. Add one line to the wrapper:

```bash
export MEMENTO_DIRECTIVES_CASES_DIR="$HOME/memento-cases"
```

When `MEMENTO_DIRECTIVES_CASES_DIR` is set, the folder wins over server recall. No API key or server is required. Set `MEMENTO_CAPTURE=0` if you also want to skip lifecycle capture.

4. Check with `MEMENTO_DIRECTIVES_MODE=shadow` for a day, then read the log:

```bash
jq -c 'select(.inj_id) | {ts, n: (.cases | length), fallback, ids: [.cases[].id]}' \
  ~/.claude/state/directive-log/injections-*.jsonl
```

When the expected lines show up in `cases`, switch to `live`. Folder matching scores how many directive tokens appear in the prompt. At least half the tokens must overlap for a case to stay eligible.

## 1. Store directives as cases (server path)

Store each directive as one semantic memory with the `case` tag. Split a directive longer than 300 characters into two memories.

```javascript
remember({
  type: "semantic",
  content: "Merge risk:low PRs after CI passes. Ask the user for medium/high.",
  tags: ["case"]
});
```

Keep the few rules that must always apply (under 1 KB) in a pinned file instead, for example `~/.claude/pinned-directives.md`.

## 2. Register the hook

Set the environment variables in a wrapper script and run the CLI from it. Putting the API key in the `env` block of `settings.json` exposes it to every process Claude Code starts, so read it inside the wrapper.

```bash
#!/usr/bin/env bash
# ~/.claude/hooks/memento-directives.sh  (reuse for Codex/Cursor; change HOST only)
HOST="${1:-claude-code}"   # claude-code | codex | cursor
export MEMENTO_DIRECTIVES=1
export MEMENTO_DIRECTIVES_MODE=shadow
export MEMENTO_DIRECTIVES_PINNED_FILE="$HOME/.claude/pinned-directives.md"
# replace your-token-read-command with a command that reads a token listed in MEMENTO_API_TOKENS
export MEMENTO_API_KEY="$(your-token-read-command)"
exec memento hook "$HOST"
```

If the global install has no `memento` command ([#1492](https://github.com/jee1/memento/issues/1492)), replace the last line with `exec node "$(npm root -g)/memento-mcp-server/dist/cli.js" hook "$HOST"`.

**Claude Code** — register under `UserPromptSubmit` and `PreCompact` in `~/.claude/settings.json`:

```json
{
  "hooks": {
    "UserPromptSubmit": [
      { "hooks": [{ "type": "command", "command": "~/.claude/hooks/memento-directives.sh claude-code", "timeout": 5 }] }
    ],
    "PreCompact": [
      { "hooks": [{ "type": "command", "command": "~/.claude/hooks/memento-directives.sh claude-code", "timeout": 5 }] }
    ]
  }
}
```

**Codex** — register a `memento hook codex` wrapper under `UserPromptSubmit` and `PreCompact` in `~/.codex/hooks.json` (same file `memento connect codex` updates for lifecycle handlers).

**Cursor** — register a `memento hook cursor` wrapper under `beforeSubmitPrompt` in `~/.cursor/hooks.json`. The Cursor path injects directives only; it does not run lifecycle capture.

Claude Code and Codex hooks also run lifecycle capture, so the raw prompt is stored as an observation on the local server. To disable lifecycle capture and keep directive injection only, set `MEMENTO_CAPTURE=0` (#1494).

## 3. Review the shadow log

`shadow` does not change the agent's output. It only records what the hook would have injected. After a few days, read the log.

```bash
jq -c 'select(.inj_id) | {ts, n: (.cases | length), fallback, ids: [.cases[].id]}' \
  ~/.claude/state/directive-log/injections-*.jsonl
```

Check:

- When the agent broke a directive, was that directive in the `cases` of that prompt?
- Do unrelated cases show up often ([#1493](https://github.com/jee1/memento/issues/1493))?
- Is `fallback:true` frequent? If so, check the server and the token.

Each line has `inj_id`, `ts`, `session_id`, `cwd`, `mode`, `prompt_sha1`, `cases[{id, sha1, text}]`, `skipped`, `fallback`, and `context_text`. A reset line is `{session_id, reset: true, ts}`. New injection logs also record `cases[].final_score` and `candidates[{id, final_score}]`. Deduplication still reads older logs without score fields.

## 4. Switch to live

Set `MEMENTO_DIRECTIVES_MODE` to `live` in the wrapper. Each prompt then gets context of this shape:

```text
[inj:<first 8 chars of session>-<epoch ms>-<first 6 hex of prompt sha1>]
<pinned directives>
- <case text>
[cases-in-context: <case ids injected in this session>]
```

Use the `inj_id` to find in the log which directives were in context at that point.

## Environment variables

| Variable | Meaning |
|----------|---------|
| `MEMENTO_DIRECTIVES` | Enabled only when `1` or `true` |
| `MEMENTO_DIRECTIVES_MODE` | `shadow` (default) or `live` |
| `MEMENTO_DIRECTIVES_PINNED_FILE` | Pinned directives file prepended every time (1 KB max) |
| `MEMENTO_DIRECTIVES_SKIP_PREFIXES` | List of strings separated by `\|`. A prompt that starts with one of them (for example a notice a tool adds on its own) skips candidate lookup. Pinned directives and the log line still apply. Empty by default, so nothing is skipped |
| `MEMENTO_DIRECTIVES_STRIP_BLOCKS` | List of rules separated by `\|`. A rule is `open` or `open=>close`. From a line that starts with `open` (leading spaces ignored) through `close` (inclusive), or through the end of that paragraph (before a blank line) when there is no `close`, the text is treated as a tool bundle and removed from the prompt. A prompt with human text after a bundle looks up cases with that text. With nothing left it is skipped and the log records `skipped:bundle-only`. `close` must be on the opening line after `open`, or at the end of a later line within 300 lines. When it is not found, only the opening line is removed (a rule with no `close` removes the opening paragraph), so a long bundle whose `close` is more than 300 lines away leaves the rest of the bundle in the query. A bundle of the same rule opened inside another is closed by its matching `close` (rules whose `open` and `close` are the same text are not paired). Spaces around a rule are dropped, and `|` and `=>` cannot be used in the text. A prompt whose bundle was removed gets `case_query_stripped: true` in its log line. Examples: `[Image #=>]` (image placeholder), `[Tool notice:=>────────────` (multi-line notice). A prompt that also matches `MEMENTO_DIRECTIVES_SKIP_PREFIXES` is skipped first. Default rules exist separately (see `MEMENTO_DIRECTIVES_DEFAULT_STRIP` below). Rules you set are tried first and the default rules are added after them. For example, an Orca user adds `[Orca: =>]` |
| `MEMENTO_DIRECTIVES_DEFAULT_STRIP` | `0`, `false`, `off`, `no` or `disabled` turns the default rules off. The only default rule is the image marker `[Image #N]` that Claude Code puts before the human text. It removes only a marker at the start of a line that is `[Image #`, then digits only, then `]`, followed by a space, the end of the line or another image marker. A mention in the middle of a line, a `>` quote, an unclosed line, a line with non-digit text before the first `]`, a marker with text glued right after it (`[Image #2](url)`), and lines inside a code fence (````` or `~~~`) stay as the user's text. A marker the user typed by hand at the start of a line, such as `[Image #1] `, cannot be told apart from the one Claude Code adds, so it is removed. `<task-notification>` prompts have no human text and are already skipped whole. The hooks documentation says `[Pasted text #N]` arrives expanded, and other markers (IDE selection, system reminders and the like) could not be confirmed to reach this hook's input, so they are not default rules |
| `MEMENTO_DIRECTIVES_LOG_DIR` | Log folder. Default `~/.claude/state/directive-log` |
| `MEMENTO_DIRECTIVES_CASES_DIR` | Markdown case folder used without a server. Wins over server recall when set |
| `MEMENTO_CONFIG_DIR` | Folder that holds `server.json`. Default `~/.memento` |
| `MEMENTO_API_KEY` | Server API token (not needed for the folder path) |

## Limits

- The markdown folder matches by local token overlap only. It does not use server embedding recall.
- Cursor supports `beforeSubmitPrompt` only. Dedup reset after compaction is available on the Claude Code/Codex `PreCompact` path.
