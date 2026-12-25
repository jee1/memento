# User Manual

Memento is an MCP (Model Context Protocol) server designed for AI agents to store and retrieve information across conversations and work sessions. An agent can save important decisions, technical knowledge, and in-progress context to Memento, then recover that continuity in later sessions using `recall` or `memory_injection`.

This manual covers everyone from first-time installers to developers integrating programmatically through the HTTP client. Work through **Getting Started** for install and MCP wiring, then the later sections for memory types, tools, and the dashboard.

## Getting Started

Pick a path by role. Full install detail: [INSTALL.en.md](../../../INSTALL.en.md).

**Everyday use (recommended):** attach via `npx` in Cursor, Claude Desktop, and similar hosts. See **Connecting an MCP Client** below and the [Cursor MCP Setup Guide](./cursor-mcp-setup.md).

**Contributing / debugging:** clone and build from source.

```bash
git clone https://github.com/jee1/memento.git
cd memento
npm install
cp env.example .env   # optional — defaults work
npm run build
npm run db:init
npm run dev           # MCP stdio (hot reload)
```

**Ops / Docker:**

```bash
npm run docker:dev    # or npm run docker:prod
# equivalent: docker compose -p memento -f docker/docker-compose.dev.yml up -d
curl http://localhost:9001/health   # recommended-profile port; code default is 3000 — see INSTALL «Ports»
```

By default MCP `tools/list` advertises only **`recall` · `remember` · `memory_injection` · `feedback`**. Set `MEMENTO_TOOLSET=full` to list all registered tools.

### Connecting an MCP Client

#### Claude Desktop

Open the Claude Desktop configuration file and add the Memento server entry. For everyday use prefer `npx memento-mcp-server@latest` (same as Cursor); the snippet below is the local-build path.

- **Windows**: `%APPDATA%\Claude\claude_desktop_config.json`
- **macOS**: `~/Library/Application Support/Claude/claude_desktop_config.json`

```json
{
  "mcpServers": {
    "memento": {
      "command": "node",
      "args": ["path/to/memento/packages/memento-server/dist/server/index.js"],
      "env": {
        "NODE_ENV": "production"
      }
    }
  }
}
```

Restart Claude Desktop after saving the file to activate the Memento MCP tools.

#### Cursor

**Everyday use (recommended):** connect with `npx`.

```json
{
  "mcpServers": {
    "memento": {
      "command": "npx",
      "args": ["-y", "memento-mcp-server@latest"],
      "env": {
        "DB_PATH": "/absolute/path/to/data/memory.db"
      }
    }
  }
}
```

**Contributing / debugging:** build locally, then point stdio at `packages/memento-server/dist/server/index.js` (`npm install && npm run build`). Do not confuse this with URL-based MCP config.

Full examples and troubleshooting: [Cursor MCP Setup Guide](./cursor-mcp-setup.md). If the HTTP server is running, clients may also use `http://127.0.0.1:<port>/mcp` (recommended profile `9001`, code default `3000`).

## Storing Memories

The simplest way to store information is through the `remember` MCP tool, which any connected MCP client (Claude Desktop, Cursor, etc.) can call directly. When the HTTP server is also running, you can store memories programmatically using the `@jee1/memento-client` package.

HTTP URL examples use the recommended profile `http://localhost:9001` (code default port is `3000`). Override with `MCP_SERVER_PORT` / `PORT`. Start with `npm run dev:http` in development. See [INSTALL.en.md](../../../INSTALL.en.md) «Ports».

```typescript
import { MementoClient } from '@jee1/memento-client';

const client = new MementoClient({
  serverUrl: 'http://localhost:9001',
});

await client.connect();

// `type` is required (omission is rejected)
await client.remember({
  content: 'User asked about React Hooks; explained the difference between useState and useEffect.',
  type: 'episodic',
});

await client.remember({
  content: 'Decided to introduce TypeScript across the project.',
  type: 'episodic',
  tags: ['typescript', 'decision', 'project'],
  importance: 0.8,
});

await client.remember({
  content: 'Summary of React Hook usage patterns',
  type: 'semantic',
  tags: ['react', 'hooks', 'programming'],
});
```

The CLI equivalent looks like this:

```bash
memento remember --content "React Hook usage patterns" --type semantic --tags "react,hooks,programming"
```

For full CLI documentation, see the [Memento CLI for AI Guide](./memento-cli-for-ai.md).

## Understanding Memory Types

Memento distinguishes four memory types that govern storage purpose and automatic expiry.

**Working memory** holds temporary context for the current session. After 48 hours the daily cleanup soft-deletes it, and it is permanently deleted after a 30-day grace period. This suits in-progress bug fixes, scratch notes, or ephemeral task state.

**Episodic memory** records events and experiences — meeting outcomes, task completion notes, project milestones. There is no fixed expiry. A memory not used by recall or injection for 30 days whose low importance gives a forget score of 0.6 is soft-deleted, then permanently deleted after a 30-day grace period. Pinned memories stay.

**Semantic memory** holds knowledge that should last: technical explanations, architectural guidelines, team conventions. After 180 days without use it is soft-deleted only when its forget score reaches 0.6, which takes low importance.

**Procedural memory** captures repeatable processes such as deployment steps, configuration procedures, and troubleshooting runbooks. After 90 days without use it follows the same forget-score rule.

Memories tagged `user-directive` (the owner's standing instructions) are never removed by the automatic cleanup, whatever their type.

While a semantic memory that summarizes episodic memories (for example from sleep consolidation) still exists, the automatic cleanup also keeps those source episodes. Once the summary is deleted, the sources follow the rules above again. By default sleep consolidation only links similar episodic memories and writes no summary (set `CONSOLIDATION_MODE=summarize` to write them). With default settings the summaries it has written (importance 0.55) are never removed by the automatic cleanup, so their sources stay until you delete the summary. Deleting a source yourself with `forget` still works.

```bash
# Working memory — short-lived context
memento remember --content "Bug fix in progress: null check on auth middleware" --type working

# Episodic memory — record an event
memento remember --content "Decisions made in today's sprint planning" --type episodic --tags "meeting,decision"

# Semantic memory — accumulate knowledge
memento remember --content "React Hook fundamentals and usage" --type semantic --tags "react,hooks"

# Procedural memory — document a process
memento remember --content "Docker container deployment steps" --type procedural --tags "docker,deployment"
```

## Searching Memories

When retrieving memories, Memento runs a hybrid search that combines FTS5 full-text search with vector similarity. This means a query does not need to match the exact wording of a stored memory — semantically related content surfaces too.

```typescript
// Basic hybrid search
const result = await client.hybridSearch({
  query: 'React Hook usage',
});

// Shift weight toward vector search for meaning-driven retrieval
const tuned = await client.hybridSearch({
  query: 'TypeScript interfaces',
  vectorWeight: 0.8,
  textWeight: 0.2,
});
```

From the CLI, use the `recall` command.

```bash
# Basic search (--type required)
memento recall --query "React Hook" --type episodic --limit 5

# Narrow by type and tags
memento recall --query "TypeScript" --type semantic --tags "programming" --limit 10
```

Search results include a `score` (relevance) and `recall_reason` (why the memory was returned), which helps you understand and refine retrieval behavior.

### Configuring Embeddings

Memento defaults to a local multilingual-e5-small-ko-v2 embedding model (provider `minilm`), which works without an API key. For higher-quality semantic search, switch to OpenAI or Gemini embeddings via the `EMBEDDING_PROVIDER` environment variable. Supported values are `tfidf`, `lightweight`, `minilm`, `openai`, and `gemini`.

```bash
# In your .env file
EMBEDDING_PROVIDER=minilm       # Default — no API key needed
# EMBEDDING_PROVIDER=openai     # Higher quality; requires API key
OPENAI_API_KEY=your_key_here
# EMBEDDING_PROVIDER=gemini
GEMINI_API_KEY=your_key_here
```

With semantic embeddings active, a search for "car" can match memories containing "vehicle," and a search for "programming" will surface memories about "coding."

## HTTP dashboard — Status (first screen)

After sign-in, `/dashboard` opens on the **Status** tab. Three zones (system OK / doing work / needs action) render `/admin/ops/summary` `zones`. Colors come only from server `severity`. Refresh is manual. Row names are shown in Korean; window labels read as “last 7 days” / “last 30 days” (Korean UI: 「최근 7일」「최근 30일」). Opaque rows (item-filter kept/dropped, empty injection, gate drift, review net flow, and similar) get a one-line gloss on hover and in **What is this?**.

Below the zones, the **Embedding health** card shows how many problems the selected provider (default `minilm`, the same count as the zone's embedding row) has and the coverage: the share of active memories whose embedding exists, is readable, and matches the expected dimensions and model. It reads `GET /admin/embedding-health` directly. With 0 problems it says no action is needed. With problems it lists each kind with its fix and the command to check targets first: `npm run reindex-embeddings -- --provider <provider> --dry-run`. Expand **Details and terms** for per-kind counts and definitions (missing, unreadable, dimension mismatch, provider drift, model drift). Click a count to list the affected memories, and click an ID to open it in the Memory finder tab.

## HTTP dashboard — Review queue and supersede candidates

The dashboard has seven tabs: Status, Review queue, Jobs, Memory finder, Anchor Map, Memory Graph, Settings. Candidates a person approves live in one place, the **Review queue** tab. The top is the keep-or-ignore decision for memories that have gone unused. The collapsed **Supersede approval** section loads the list of old/new memory pairs when you expand it.

- The keep-or-ignore table headers (Memory ID in Korean UI), status, and reason labels are localized. Reasons read as human sentences (importance vs threshold, unused days). Due dates show as `YYYY-MM-DD` or “N days left” on one line. Long memory IDs truncate with an ellipsis; full memory and candidate IDs live in the preview. At 390px each row becomes a name/value card so cells do not wrap glyph-by-glyph. At 768px and narrower, the preview is hidden until you select a row, then appears below the table.
- Select a candidate to see both full bodies, the rationale, and the quoted evidence. Approval stays disabled until both bodies have loaded.
- **Approve** moves the old memory's read path to the new memory. Supersede approval must be on in the Settings tab; when it is off the button is disabled and says why.
- **Restore** undoes an approval. **Dismiss** takes a reason and keeps the same pair from reappearing.
- On the Status tab, the "supersede candidates waiting" row in the needs-action zone has a link that opens this section expanded.
- Verdicts read as confirmed replacement, pending, or compatible. Only the first two can be approved.
- The collapsed **Deleted memories** section (「삭제된 기억」) lists soft-deleted memories when you expand it: deletion time, type, the start of the content, why it was deleted (automatic forgetting, manual delete, self-check cleanup, project cleanup), and days left before permanent deletion. **Restore** brings the memory back into search. A memory superseded by a newer one stays out of search even after restore, and the screen says so. Working memories expire by creation time, so a restored one can be deleted again at the next cleanup. Memories the cleanup never removes (such as the `user-directive` tag) read as “not deleted”.

## HTTP dashboard — Anchor Map

The **Anchor Map** tab on `/dashboard` shows slot A/B/C anchors and nearby memories. Memory nodes fill with the nearest membership color, fade with hop distance, and use a second-membership stroke when multi-owned. Slot letters appear in labels, hover text, and the detail panel. See [how to check anchor connections](./how-to-check-anchor-connections.md) for the `anchors` response field and color rules.

## HTTP dashboard — Memory Graph

The Memory Graph tab on `/dashboard` (or `/graph`) shows memory and relation nodes. **Full load** requests up to 5,000 nodes. After the layout settles, the view fits the node bbox twice (tick 100 and simulation end); the toolbar **Fit view** button runs the same fit again. The zoom floor can drop below `0.1` when the graph is large (`min(0.1, k_fit*0.8)`). Below `k < 0.4` node labels hide; circle hover tooltips still work. API parameters are in the KO [relation graph API](../../api/ko/relation-graph-api.md) `GET /admin/graph` section.

## HTTP dashboard — Jobs tab

After starting the HTTP admin server (`npm run dev:http`) and signing in at `/dashboard`, open the **Jobs** tab to view schedules, the queue, and run history. Job names show a Korean label first with the English key beside them (for log search). Intervals read as “every day” / “every 5 minutes”, and timestamps use Korea local time. **Refresh** loads each job’s interval, status, and role **`description`**. The same sentence appears under the schedule name, in the drawer, and in **What is this?**. Descriptions live in `@memento/core` `batch-scheduler-job-descriptions.ts`.

## HTTP dashboard — Memory finder

The **Memory finder** tab opens one memory by ID or by search. Headers use Korean labels (memory ID, type, agent); ID values stay as English identifiers.


## HTTP dashboard — Settings tab

The **Settings** tab changes 13 feature flags and operating knobs without a restart. Each row shows the key, a description, the effective value, a source badge (DB, .env, default), the code default, the risk level, how the change applies (immediately or after a restart) and the last change (who, when). A row whose value comes from the DB or differs from the default carries a **differs from default** badge. A value the code does not read in the current combination, because a parent switch masks it (`LLM_MODEL_RELATION_EXTRACTION` while the relation extraction provider is typesafe, the three rejection gate thresholds while the gate is off, ollama, or typesafe with an empty `TYPESAFE_API_KEY`, `CONSOLIDATION_JUDGE_THRESHOLD` while the judge is off or the key is empty), gets a **적용 안 됨** (not applied) badge and the reason under the key description. The value is kept, so it applies again once the parent switch is turned back on. **Change** opens a confirmation dialog with the old and new value, and the change is saved only with a reason. Medium and high risk keys get an emphasized warning, and restart keys say they apply after a restart. **Revert** on a row with a DB value uses the same dialog and reason. The history table below can be filtered by key. Secrets, infrastructure and the embedding model appear in a read-only list with the key and whether it is set; secret values never reach the page.

## Managing Memories

### Pinning and Unpinning

To protect a memory from TTL-based deletion, pin it with the `pin` MCP tool or `client.pin(memoryId)`. A pinned memory remains until you explicitly delete it. Use `client.unpin(memoryId)` to remove the pin and restore normal TTL behavior.

### Deleting Memories

Deletion comes in two forms. A soft delete marks the memory as deleted and may be recoverable; a hard delete removes it permanently.

```bash
# Soft delete
memento forget --id mem_xxxxx

# Hard delete — irreversible
memento forget --id mem_xxxxx --hard --confirm true
```

From the client library: `client.forget(memoryId, hard)`.

### Providing Feedback

You can signal whether a recalled memory was useful via the `feedback` MCP tool or `client.feedback(...)`. This information can help tune retrieval quality over time.

## Using Tags

Tags are the primary way to organize and filter memories. A consistent tagging convention pays off when you need to retrieve memories across a large collection.

Suggested tag categories:

- **Language/Technology**: `javascript`, `typescript`, `react`, `docker`
- **Category**: `programming`, `design`, `meeting`, `decision`
- **Status**: `todo`, `in-progress`, `completed`, `blocked`
- **Priority**: `critical`, `important`, `nice-to-have`

For multi-project setups, the simplest isolation strategy is a consistent project tag.

```bash
memento remember --content "Project A architecture decision" --type episodic --tags "project-a,architecture,decision"
memento recall --query "architecture" --type episodic --tags "project-a"
```

## Memory Relationships

You can link memories to one another using the `add_relation` MCP tool. Once memories are connected, `get_relations` lists the connections, and `get_memory_neighbors` retrieves related memories alongside a given starting memory, making it easier to navigate clusters of related knowledge.

See the [Relation Labeling Guide](./relation-labeling-guide.md) for details on relationship types and usage patterns.

## Troubleshooting

### Cannot Connect to the Server

First confirm the server is running. For stdio, test it by running `node packages/memento-server/dist/server/index.js` directly. For HTTP, check `curl http://localhost:9001/health`. HTTP port is recommended-profile `9001` (code default `3000`), configurable via `MCP_SERVER_PORT`.

If the build output is missing, run `npm run build` first. The entry point is `packages/memento-server/dist/server/index.js`.

### No Search Results

Try different keywords or relax your type/tag filters. Verify the memory was actually saved by checking `recall` with a broad query. If the embedding provider was changed between storage and search, semantic similarity scores may differ from expectations.

### Reviewing Logs

During local development, the `npm run dev` terminal shows server output. For database and migration issues, run `npm run db:check-migration`.

For Docker deployments:

```bash
docker compose -f docker/docker-compose.dev.yml logs -f
docker compose -f docker/docker-compose.dev.yml ps
```

## FAQ

**Are memories automatically deleted?**

It depends on the type. Working memory is soft-deleted after 48 hours. Episodic memory unused by recall or injection for 30 days, procedural for 90 days, and semantic for 180 days are soft-deleted when their forget score (age, no use, low importance) reaches 0.6. In practice this is mostly low-importance episodic memory. Cleanup runs every cleanup interval (a day by default), and after a restart the first run waits until that interval has passed since the last successful run (a restart alone does not trigger it; with no success on record it runs at startup), and each run soft-deletes at most `FORGETTING_MAX_SOFT_DELETES_PER_RUN` (default 100) memories, not counting working memory. Later runs delete the rest. Soft-deleted memories are permanently deleted after 30 days (`SOFT_DELETE_GRACE_PERIOD_DAYS`). Pinned memories are never deleted automatically, whatever their type. The source episodes of a summary are not deleted automatically until that summary is deleted.

**How do I keep a memory permanently?**

Pin it with the `pin` MCP tool or `client.pin(memoryId)`. Pinned memories are excluded from automatic expiry.

**How do I improve search accuracy?**

Use specific, contextual queries and attach meaningful tags when storing memories. Submit `feedback` signals after retrieval to help refine results. For the best semantic search quality, use the local model (`minilm`) or an API-backed embedding provider rather than TF-IDF.

**Where is the database stored?**

The default location is `~/.memento/memory.db`. Override this with the `DB_PATH` environment variable or the `--db-path` flag. Absolute paths are recommended for predictable behavior across different working directories.

## Additional Resources

- [API Reference](../../api/en/api-reference.md)
- [Developer Guide](developer-guide.md)
- [Memento CLI for AI Guide](../ko/memento-cli-for-ai.md)
- [Cursor MCP Setup Guide](./cursor-mcp-setup.md)
- [npx Troubleshooting](../../operations/en/npx-troubleshooting.md)
- [Node.js Version Compatibility](../../operations/en/troubleshooting-node-version.md)
- [GitHub Repository](https://github.com/jee1/memento)
