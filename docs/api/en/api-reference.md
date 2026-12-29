# API Reference Documentation

## Overview

Memento talks to AI agents through the **Model Context Protocol (MCP)**. Agents read and write memory via **Tools** such as `remember` and `recall`, and can pull single memories or cached search results through **Resources**. This document is the full contract reference in one place.

If you are integrating for the first time, start the server using the [User Manual](../../guides/en/user-manual.md) and [Cursor MCP Setup](../../guides/en/cursor-mcp-setup.md), then use this page for **call shapes and parameters**. HTTP admin routes (`/admin/*`, `/tools/*`) use a different browser-session and API-key boundary—see [Security](../../reference/en/security.md).

## 🔄 Lightweight Hybrid Embedding

When cloud APIs are unavailable or fail, Memento can fall back to **TF-IDF lightweight embeddings** without changing your call sites. The `EmbeddingService` interface stays the same. Lightweight mode uses 512-dimensional vectors, Korean/English stopword handling, and cosine similarity; OpenAI failures trigger a transparent fallback. It is fast and light on memory but closer to keyword search than deep semantic matching.

### Performance, cache, and DB optimize are HTTP-only

`get_performance_metrics`, `get_cache_stats`, `clear_cache`, and `optimize_database` are **not** MCP tools. Use the [Administrator API](#administrator-api) [Performance Monitoring API](#performance-monitoring-api) and database admin endpoints instead.


## MCP Tools (Core 21)

Tools exposed over MCP are what **agents call during a session**: memory, relations, and quality helpers. Operational work—anchor restore, embedding migration, episodic→semantic batch conversion, meta stats—lives on the HTTP [Administrator API](#administrator-api) only. The list below is a category index; parameters and examples follow in each subsection.

### Memory (8)
`remember`, `recall`, `feedback`, `forget`, `pin`, `unpin`, `get_memory_neighbors`, `memory_injection`

### Anchor (4)
`set_anchor`, `get_anchor`, `search_local`, `clear_anchor`

### Procedural (3)
`remember_procedure`, `procedural_diff`, `procedural_rollback`

### Relations (3)

> **Removed (#1237, 2026-10-03)** — `extract_triples`, automatic triple extraction, and the `kg_triple` schema were removed. 78% of generated semantics were context-free fragments and search, recall, and memory_injection never read triple structure (#1230, #1235).

`add_relation`, `get_relations`, `remove_relation`

### Quality & export (3)
`get_introspection_summary`, `get_telemetry_summary`, `export`

**HTTP only (not MCP):** `restore_anchors`, `migrate_embeddings`, `get_meta_memory_stats` — see [Administrator API](#administrator-api).

### remember

Stores a new memory. Use `type` to pick working/episodic/semantic/procedural; from v1.18+ omitting `type` is rejected. Embedding and relation extraction may run asynchronously after save.

#### Parameters

```typescript
interface RememberParams {
  content: string;                    // Content to remember (may be omitted when an episodic `record` is given)
  record?: {                          // Episodic work record (#1446). Embedding and FTS see field values only, without labels
    decision: string;                 // What was decided
    rationale: string;                // Evidence (measurements, error text, file:line)
    rejected: string;                 // Alternatives considered and why they were not chosen
    failed: string;                   // Failed attempts and causes (empty string allowed)
    next_blocker: string;             // What will block the next session
  };
  type: 'working' | 'episodic' | 'semantic' | 'procedural';  // Memory type (required; omission is rejected)
  tags?: string[];                   // Tag array (optional)
  importance?: number;               // Importance (0-1, default: 0.5)
  source?: string;                   // Source (optional)
  privacy_scope?: 'private' | 'team' | 'public';  // Privacy scope (default: 'private'). Session injection for an agent-bound token leaves out other agents' team and public
}
```

#### Response

```typescript
interface RememberResult {
  memory_id: string;                 // Unique ID of created memory (the existing memory's ID when reconfirmed is present)
  created_at: string;               // Creation time (ISO 8601)
  type: string;                     // Memory type
  importance: number;               // Importance
  reconfirmed?: { memory_id: string; num_times: number; last_mentioned_at: string };  // Only when a live memory with identical content exists in the same scope and was reconfirmed instead of creating a new row (#1938). No related_memories or similarity_warning then
  similarity_warning?: object;      // Present when similar memories exist in the same scope (candidates, suggestion, action)
  related_memories?: {              // Only when candidates exist (not with MEMENTO_REMEMBER_DEDUP_MODE=off, an explicit memory_id, or a token scope without read access such as tools:write only). Related, not duplicates (#1920)
    note: string;                   // Fixed English notice sentence
    items: { memory_id: string; type: string; summary: string }[];  // Top N, merge target excluded
  };
}
```

The count and summary length of `related_memories` are set by `MEMENTO_REMEMBER_RELATED_MAX` (default 3, 0 disables) and `MEMENTO_REMEMBER_RELATED_SUMMARY_CHARS` (default 120).

With `MEMENTO_MEMORY_LINK=record`, the response also carries `link_question: { memory_id, earlier_id, question }` when an earlier memory mentions the same issue number. Answer it with the `link_memory` tool; its input schema describes the answer. Only the memory ids and the verdict are recorded, and search does not use them. With the default `off`, neither the field nor the tool exists.

#### Usage Example

```typescript
// Use the workspace package `@jee1/memento-client` (see `packages/memento-client`).
import { createMementoClient } from '@jee1/memento-client';

const client = createMementoClient();
await client.connect();

// Basic usage
const result = await client.callTool('remember', {
  content: "User asked about React Hooks and I explained the difference between useState and useEffect."
});

// Advanced usage
const result = await client.callTool('remember', {
  content: "Decided to introduce TypeScript in the project.",
  type: 'episodic',
  tags: ['typescript', 'decision', 'project'],
  importance: 0.8,
  source: 'meeting-notes',
  privacy_scope: 'team'
});
```

### recall

Runs hybrid search (FTS5 + vectors) for a `query` of key words. Narrow layers with `type` or `memory_types`, and combine `owner_id`, `project_id`, tags, and time filters. Often paired with `memory_injection` before agent work.

- `filters_applied` in the response is not an echo of the request. It lists only the filters that carry a value, and the same filters apply to both the text and vector lanes.
- `include_score_breakdown` is ignored when `include_metadata=false`.
- `auto_set_anchor` defaults to on. Set `MEMENTO_AUTO_SET_ANCHOR_DEFAULT=false` to turn the default off.

#### Parameters

```typescript
interface RecallParams {
  query: string;                     // Search query (required)
  filters?: {
    type?: ('episodic' | 'semantic')[];  // Memory type filter
    tags?: string[];                 // Tag filter
    project_id?: string;             // Project ID filter
    time_from?: string;              // Start time (ISO 8601)
    time_to?: string;                // End time (ISO 8601)
  };
  limit?: number;                    // Result limit (default: 8)
}
```

#### Response

```typescript
interface RecallResult {
  items: MemoryItem[];              // List of found memories
  total_count: number;              // Total result count
  query_time: number;               // Search time (ms)
}

interface MemoryItem {
  id: string;                       // Memory ID
  content: string;                  // Memory content
  type: string;                     // Memory type
  importance: number;               // Importance
  created_at: string;               // Creation time
  last_accessed: string;            // Last access time
  pinned: boolean;                  // Pinned status
  score: number;                    // Search score
  recall_reason: string;            // Search reason
  tags?: string[];                  // Tags
  partially_superseded_by?: {       // Newer memories that changed some values in this one (partial verdict, #1943). Absent when none
    memory_id: string;              // New memory ID
    note: string;                   // "일부 값이 <new memory id> 로 바뀜"
  }[];
}
```

A partial supersede means only some values in an old memory that holds several facts have changed. The old memory still holds true facts, so it stays in search, and its item points at the new memory through `partially_superseded_by`. The source is the supersede candidate row (verdict `partial`, not dismissed, the latest judgment for the pair, both quotes still present in both bodies); no new relation type is created. Dismiss the candidate to remove the note. The judge can be wrong, so a human may still approve a `partial` row as a full supersede after checking what would be lost (`accept_lost_facts` on the apply endpoint, #1983); the old memory is then hidden.

#### Usage Example

```typescript
// Basic search
const result = await client.callTool('recall', {
  query: "React Hook usage"
});

// Filtered search
const result = await client.callTool('recall', {
  query: "TypeScript",
  filters: {
    type: ['episodic', 'semantic'],
    tags: ['javascript', 'programming'],
    time_from: '2024-01-01T00:00:00Z'
  },
  limit: 10
});
```

### feedback

Records whether a memory returned by `recall` was actually helpful. This feeds search ranking and quality telemetry; agents often call it asynchronously right after recall with `helpful: true|false`. You may optionally attach a `score_breakdown` snapshot and comment.

#### Parameters

```typescript
interface FeedbackParams {
  memory_id: string;                // Target memory ID (required)
  helpful: boolean;                 // true=helpful, false=not helpful (required)
  comment?: string;                 // Optional comment (max 4096 chars)
  score?: number;                   // Optional score
  score_breakdown?: object;         // recall item score_breakdown snapshot (JSON, size limit applies)
  session_id?: string;              // Session identifier (optional)
  agent_id?: string;                // Agent identifier (optional)
}
```

#### Usage Example

```typescript
await client.callTool('feedback', {
  memory_id: 'mem_abc123',
  helpful: true,
  comment: 'Matched our previous JWT expiry handling'
});
```

### get_memory_neighbors

When you already have one memory from `recall` and want more in the same vein, this tool walks vector similarity to find neighbors. Tune `similarity_threshold` to cut noise; useful for expanding context before graph hops.

#### Parameters

```typescript
interface GetMemoryNeighborsParams {
  memory_id: string;                  // Memory ID to query (required)
  limit?: number;                     // Maximum number of neighbor memories to return (default: 5, max: 50)
  similarity_threshold?: number;      // Similarity threshold (0.0 ~ 1.0, default: 0.8)
}
```

#### Response

```typescript
interface GetMemoryNeighborsResult {
  memory_id: string;                  // Queried memory ID
  neighbors: NeighborMemory[];        // List of neighbor memories
  total_count: number;                 // Number of returned neighbor memories
  query_time: number;                  // Query execution time (ms)
}

interface NeighborMemory {
  id: string;                         // Neighbor memory ID
  content: string;                    // Neighbor memory content
  type: string;                       // Neighbor memory type
  similarity: number;                 // Similarity score (0.0 ~ 1.0)
  importance?: number;                // Importance
  created_at?: string;                // Creation time
  tags?: string[];                    // Tags
}
```

#### Usage Example

```typescript
// Basic usage (retrieve 5 neighbor memories with similarity >= 0.8)
const result = await client.callTool('get_memory_neighbors', {
  memory_id: 'mem_123'
});

// Advanced usage (retrieve 10 neighbor memories with similarity >= 0.7)
const result = await client.callTool('get_memory_neighbors', {
  memory_id: 'mem_123',
  limit: 10,
  similarity_threshold: 0.7
});

// Use results
result.neighbors.forEach(neighbor => {
  console.log(`Similar memory: ${neighbor.content} (similarity: ${neighbor.similarity})`);
});
```

### pin / unpin

`pin` exempts a memory from forgetting and boosts search rank. `unpin` clears the pin. Both take a single `memory_id`. `pin` fails for a memory that is already deleted.

#### pin Parameters

```typescript
interface PinParams {
  memory_id: string;                // Memory ID to pin (required)
}
```

#### unpin Parameters

```typescript
interface UnpinParams {
  memory_id: string;                // Memory ID to unpin (required)
}
```

#### Response

```typescript
interface PinResult {
  success: boolean;                 // Success status
  memory_id: string;               // Memory ID
  pinned: boolean;                 // Pinned status
}
```

#### Usage Example

```typescript
// Pin memory
const result = await client.callTool('pin', {
  memory_id: 'memory-123'
});

// Unpin memory
const result = await client.callTool('unpin', {
  memory_id: 'memory-123'
});
```

### forget

Deletes a memory. Default is soft delete (`hard: false`); `hard: true` removes data in a way that is difficult to recover. A soft-deleted memory is permanently deleted by the forgetting cleanup after a 30-day grace period (`user-directive` memories are exempt, so use `hard: true` to remove a directive completely). Soft-deleting a memory that is already soft-deleted changes nothing and returns `already_deleted: true` with the original `deleted_at` (the grace period does not restart).

#### Parameters

```typescript
interface ForgetParams {
  memory_id: string;                // Memory ID to delete (required)
  hard?: boolean;                   // Hard delete flag (default: false)
}
```

#### Response

```typescript
interface ForgetResult {
  success: boolean;                 // Success status
  memory_id: string;               // Deleted memory ID
  deleted_at: string;              // Deletion time
  already_deleted?: boolean;       // true when the memory was already soft-deleted
}
```

#### Usage Example

```typescript
// Soft delete (default)
const result = await client.callTool('forget', {
  memory_id: 'memory-123'
});

// Hard delete
const result = await client.callTool('forget', {
  memory_id: 'memory-123',
  hard: true
});
```

### set_anchor

Pins the "current center" memory to slot A (immediate), B (secondary), or C (extended) during long tasks. With anchors set, `search_local` can search around that point and follow the relation graph.

#### Parameters

```typescript
interface SetAnchorParams {
  memory_id: string;                // Memory ID to set as anchor (required)
  slot: 'A' | 'B' | 'C';          // Anchor slot (required)
  agent_id?: string;               // Agent ID (default: 'default')
}
```

#### Response

```typescript
interface SetAnchorResult {
  success: boolean;                 // Success status
  memory_id: string;               // Memory ID
  slot: string;                    // Anchor slot
  agent_id: string;                // Agent ID
}
```

#### Usage Example

```typescript
// Set anchor in slot A (immediate context)
const result = await client.callTool('set_anchor', {
  memory_id: 'mem_123',
  slot: 'A'
});

// Set anchor in slot B (auxiliary context)
const result = await client.callTool('set_anchor', {
  memory_id: 'mem_456',
  slot: 'B',
  agent_id: 'my-agent'
});
```

### get_anchor

Shows which memories are pinned in slots A/B/C for an agent. Omit `slot` to read all three at once.

#### Parameters

```typescript
interface GetAnchorParams {
  slot?: 'A' | 'B' | 'C';         // Slot to query (optional, returns all if not specified)
  agent_id?: string;               // Agent ID (default: 'default')
}
```

#### Response

```typescript
interface GetAnchorResult {
  agent_id: string;                // Agent ID
  slot?: string;                   // Slot (if specific slot queried)
  anchor?: {                       // Anchor info (if specific slot queried)
    memory_id: string;
    created_at: string;
    updated_at: string;
  };
  anchors?: {                      // All anchors (if no slot specified)
    A: AnchorInfo | null;
    B: AnchorInfo | null;
    C: AnchorInfo | null;
  };
}

interface AnchorInfo {
  memory_id: string;
  created_at: string;
  updated_at: string;
}
```

#### Usage Example

```typescript
// Get specific anchor
const result = await client.callTool('get_anchor', {
  slot: 'A'
});

// Get all anchors
const result = await client.callTool('get_anchor', {});
```

### search_local

Instead of global `recall`, search narrowly from a pinned anchor via hop distance and the relation graph (`use_relations`). Handy when context is long and you only need memories near the current topic.

#### Parameters

```typescript
interface SearchLocalParams {
  slot: 'A' | 'B' | 'C';          // Anchor slot to search around (required)
  query?: string;                  // Search query (optional, returns all nearby if not provided)
  hop_limit?: number;              // Maximum hop distance (1-5, default: slot-specific)
  limit?: number;                  // Maximum results (1-100, default: 10)
  min_results?: number;            // Minimum results (0-100, default: 3)
  agent_id?: string;               // Agent ID (default: 'default')
  use_relations?: boolean;         // Use relation graph (default: true)
}
```

#### Response

```typescript
interface SearchLocalResult {
  slot: string;                    // Anchor slot
  query?: string;                  // Search query
  items: MemoryItem[];            // Found memories
  total_count: number;             // Total result count
  query_time: number;              // Query execution time (ms)
}
```

#### Usage Example

```typescript
// Search around anchor A
const result = await client.callTool('search_local', {
  slot: 'A',
  query: 'React hooks',
  limit: 10
});

// Get all memories around anchor B
const result = await client.callTool('search_local', {
  slot: 'B',
  hop_limit: 2
});
```

### clear_anchor

Clears anchors when a task ends or the topic shifts. Omit `slot` to clear every slot for the given `agent_id`.

#### Parameters

```typescript
interface ClearAnchorParams {
  slot?: 'A' | 'B' | 'C';         // Slot to clear (optional, clears all if not specified)
  agent_id?: string;               // Agent ID (default: 'default')
}
```

#### Response

```typescript
interface ClearAnchorResult {
  success: boolean;                 // Success status
  agent_id: string;                // Agent ID
  slot?: string;                   // Cleared slot
  message: string;                 // Result message
}
```

#### Usage Example

```typescript
// Clear specific anchor
const result = await client.callTool('clear_anchor', {
  slot: 'A'
});

// Clear all anchors
const result = await client.callTool('clear_anchor', {});
```

### Tools available only via HTTP API (not on MCP)

The following four tools have been removed from the MCP client and are provided only via the HTTP Administrator API:

- **restore_anchors** — Restore anchors from database → `POST /admin/anchors/restore`
- **migrate_embeddings** — Migrate embeddings between providers → `POST /admin/embeddings/migrate`
- **convert_episodic_to_semantic** — Convert episodic to semantic memory → `POST /admin/memory/convert-episodic-to-semantic`
- **get_meta_memory_stats** — Get meta memory statistics (recall success rate, confidence) → `GET /admin/memory/meta-stats`

See [Administrator API](#administrator-api) for request/response details.

## Administrator API

> **Note**: The following functions have been removed from MCP client and separated into HTTP API endpoints.

### Memory Management API

#### Get Memory Neighbors
```http
GET /memories/:id/neighbors?limit=5&similarity_threshold=0.8
```
Retrieves neighbor memories similar to a specific memory.

**Query Parameters:**
- `limit` (optional): Maximum number of neighbor memories to return (default: 5, max: 50)
- `similarity_threshold` (optional): Similarity threshold (default: 0.8, range: 0.0 ~ 1.0)

**Response:**
```json
{
  "memory_id": "mem_123",
  "neighbors": [
    {
      "id": "mem_456",
      "content": "Similar memory content",
      "type": "episodic",
      "similarity": 0.85,
      "importance": 0.7,
      "created_at": "2024-01-01T00:00:00Z",
      "tags": ["tag1", "tag2"]
    }
  ],
  "total_count": 1,
  "query_time": 45,
  "timestamp": "2024-01-01T00:00:00Z"
}
```

**Error Responses:**
- `404`: Memory not found
- `400`: Invalid parameters
- `500`: Server error

#### Memory Cleanup
```http
POST /admin/memory/cleanup
```
Runs the daily forgetting cleanup once now. It soft-deletes candidates and permanently deletes rows past the 30-day grace period. `deleted_count` is the number soft-deleted in this run, `hard_deleted_count` the number permanently deleted. One call soft-deletes at most `FORGETTING_MAX_SOFT_DELETES_PER_RUN` (default 100) non-working memories, highest forget score first. `remaining_candidates` is the number left over by that cap; the next call or cleanup run continues with them.

**Response:**
```json
{
  "message": "메모리 정리 완료",
  "deleted_count": 81,
  "hard_deleted_count": 0,
  "remaining_candidates": 0
}
```

#### Forgetting Statistics
```http
GET /admin/stats/forgetting
```
Retrieves forgetting statistics.

**Response:**
```json
{
  "message": "Forgetting statistics retrieved"
}
```

#### Undelete soft-deleted memories
```http
GET  /admin/forgetting/soft-deleted?limit=50&offset=0
POST /admin/forgetting/soft-deleted/{memory_id}/undelete
```
Memories soft-deleted by the forgetting cleanup, `forget`, or project cleanup stay for the grace period (`SOFT_DELETE_GRACE_PERIOD_DAYS`, default 30 days) and are permanently deleted by the first forgetting cleanup after it. The list is newest deletion first; `limit` is 1-200 (default 50). Each item carries `deleted_at`, `grace_expires_at` (when permanent deletion becomes possible; null for `user-directive` memories, which the cleanup never purges), `content_preview` (first 200 characters), and the latest soft-delete event's `delete_reason`, `delete_policy`, `forget_score` (null once the event has aged out).

Undelete reverts only `is_deleted` and `deleted_at`, because soft delete leaves the full-text index, embeddings, relations and `superseded_by` in place. Reindexing skips deleted memories during the grace period, so every undelete embeds the memory once with the current embedding provider (`reindex`; one call on a paid provider). Each undelete is recorded as a forgetting event `undelete` (`GET /admin/forgetting/events?action=undelete`). The undelete time is recorded as the last use, so the next forgetting cleanup does not pick the memory again right away. Two cases are not covered. `expires_by_age: true` (working) expires by `created_at` and is soft-deleted again by the next cleanup. Memories removed by introspection heal or project cleanup still meet the same condition and are removed again when that action runs again. `hidden_by_supersede: true` means a live memory supersedes it, so it stays out of recall until the supersede is restored from the supersede candidate screen. Old content history overwritten by auto-merge (`memory_content_history`) is purged at soft delete and does not come back.

Call it with a session cookie. Writes count against the admin write rate limit (30 per 15 minutes).

```bash
curl -s -c /tmp/memento-admin.cookie -X POST -H "X-API-Key: $ADMIN_API_KEY" http://localhost:9001/auth/session
curl -s -b /tmp/memento-admin.cookie 'http://localhost:9001/admin/forgetting/soft-deleted?limit=20'
curl -s -b /tmp/memento-admin.cookie -X POST http://localhost:9001/admin/forgetting/soft-deleted/mem_abc123/undelete
```

**Undelete response (200):**
```json
{
  "ok": true,
  "kind": "undeleted",
  "memory_id": "mem_abc123",
  "type": "episodic",
  "superseded_by": null,
  "hidden_by_supersede": false,
  "expires_by_age": false,
  "reindex": { "stored": 1, "failed": 0 }
}
```
`reindex: null` means the embedding service was unavailable and the memory was not re-embedded (it still appears in full-text search). `"copy_missing": true` is added when a stored attachment copy of the memory was deleted or is not on this server. Undelete does not bring the copy back.

**Rejections:** `{ "error": "Undelete rejected", "code": ... }`
- `409` `not_deleted`: the memory is not deleted
- `410` `purged`: permanently deleted (grace period expired, `forget` hard, wipe), cannot be undeleted
- `404` `not_found`: unknown id, including ids whose permanent-delete event has aged out
- `400`: invalid id

#### Download a stored attachment copy
```http
GET /admin/attachments/:id
```
Returns the stored copy of a file attached to a memory, on installations that turned on stored copies (`MEMENTO_ATTACHMENT_STORE_MAX_BYTES`). The address comes from `attachments[].copy.download` in `recall` results and `memory.attachments[].copy.download` in `GET /admin/memory/items/:memory_id`. Only a browser session cookie is accepted.

**Response (200):** the file bytes, with `Content-Disposition: attachment; filename="<first 12 characters of the sha256>.<extension>"`, the `Content-Type` recorded at save time, `Content-Length`, `X-Content-Type-Options: nosniff`, and `Cache-Control: no-store`. `Range` is not supported.

**Errors**

- `401`: no session cookie, including requests that send only an API token
- `404`: unknown id, deleted memory, or missing file. All three return the same response
- `503`: the store folder does not respond, the file cannot be read, the store folder overlaps another folder, or the overlap could not be checked

#### Memory review candidates (MVP)

Operators and agents can inspect the **review queue** (`memory_review_candidate`) over the HTTP Admin API and call `review` or `dismiss` on a candidate. Rows are refreshed periodically by the `memory_review_candidates` batch job. All routes are mounted under **`/admin`** and require the same **browser session** authentication as other admin endpoints.

> **GitHub #244 note**: Names such as `MEMORY_REVIEW_INTERVAL_MS` or `MEMORY_REVIEW_CANDIDATE_TTL_DAYS` from the issue draft do not match or are not defined in current `main`. The paths and variables below reflect the **runtime**.

##### List candidates

```http
GET /admin/memory/review-candidates
GET /admin/memory/review-candidates?status=pending
```

**Query parameters**

- `status` (optional): `pending` \| `reviewed` \| `dismissed` \| `expired`. Omit to return all statuses.

**Response (200)**

Each element of `candidates` contains only queue metadata (`id`, `memory_id`, `status`, `priority`, `reason`, `due_at`, timestamps, `metadata_json`). **`memory_item.content` and other memory body fields are not included.** Fetch the memory body via another endpoint using `memory_id`.

```json
{
  "message": "Memory review candidates",
  "candidates": [
    {
      "id": "550e8400-e29b-41d4-a716-446655440000",
      "memory_id": "mem_abc123",
      "status": "pending",
      "priority": 0.82,
      "reason": "stale_high_importance",
      "due_at": "2026-05-16T12:00:00.000Z",
      "created_at": "2026-05-02T10:00:00.000Z",
      "updated_at": "2026-05-02T10:00:00.000Z",
      "reviewed_at": null,
      "dismissed_at": null,
      "metadata_json": "{\"score_breakdown\":{}}"
    }
  ],
  "timestamp": "2026-05-02T12:00:00.000Z"
}
```

**Errors**

- `400`: invalid `status` value
- `500`: database not connected or other server error

##### Review queue SSE (optional real-time)

```http
GET /admin/memory/review-candidates/stream
```

Same **browser session** cookie as other `/admin` routes. Returns **`text/event-stream`** with:

- `retry:` reconnection hint for the browser `EventSource` client
- `event: ready` — connection established (payload `{"ok":true}`)
- `: ping` comment frames periodically to keep the connection warm
- `event: changed` — queue may have changed; payload includes `reason` (`review`, `dismiss`, or `batch_memory_review_candidates`)

The dashboard client opens this stream after the pending list loads successfully; if `EventSource` is unavailable or the stream errors, it **falls back to the existing polling** from issue #255. **Single-process only** (no cross-replica fan-out without Redis or similar).

##### Single memory preview (Admin)

When the review queue list omits body text, fetch one `memory_item` row by `memory_id` (e.g. for the dashboard preview pane).

```http
GET /admin/memory/items/:memory_id
```

- `:memory_id` must be URL-encoded and match **`mem_` + 1 to 220 letters, digits, `_`, or `-`**, or a **bare UUID** (memories created by agent session summary and promotion). Anything else returns **400**.
- Soft-deleted memories (`is_deleted = 1`) return **404**.
- Memories with attachments carry `memory.attachments` when stored copies are turned on or a copy was stored before. Each item has `index`, `kind`, `path` (relative to the inbox folder), and `copy` (`state` is `stored`, `missing`, or `not_stored`, with a `download` address when `stored`). An item whose copy could not be checked has no `copy`. Other memories do not have this field.

**Response (200)**

```json
{
  "message": "Memory item",
  "memory": {
    "id": "mem_abc123",
    "type": "semantic",
    "content": "…",
    "importance": 0.82,
    "privacy_scope": "private",
    "pinned": false,
    "created_at": "2026-05-02T10:00:00.000Z",
    "last_accessed": null,
    "last_accessed_at": null,
    "tags": null,
    "source": null,
    "project_id": null,
    "owner_id": null
  },
  "timestamp": "2026-05-03T12:00:00.000Z"
}
```

**Errors**

- `400`: invalid `memory_id` format
- `404`: not found or deleted
- `500`: database not connected or other server error

##### Mark reviewed

```http
POST /admin/memory/review-candidates/:id/review
Content-Type: application/json

{}
```

**Response (200)**

```json
{
  "ok": true,
  "candidate": {
    "id": "550e8400-e29b-41d4-a716-446655440000",
    "memory_id": "mem_abc123",
    "status": "reviewed",
    "priority": 0.82,
    "reason": "stale_high_importance",
    "due_at": "2026-05-16T12:00:00.000Z",
    "created_at": "2026-05-02T10:00:00.000Z",
    "updated_at": "2026-05-02T12:00:00.000Z",
    "reviewed_at": "2026-05-02T12:00:00.000Z",
    "dismissed_at": null,
    "metadata_json": null
  },
  "timestamp": "2026-05-02T12:00:00.000Z"
}
```

**Errors**

- `400`: `:id` is not a UUID
- `404`: candidate missing — body includes `code`: `memory_review_candidate_not_found`
- `409`: not `pending` (e.g. double submit) — `code`: `memory_review_candidate_not_actionable`
- `500`: other server error

##### Dismiss candidate

```http
POST /admin/memory/review-candidates/:id/dismiss
Content-Type: application/json

{}
```

Responses and error mapping match **Mark reviewed**; on success `status` becomes `dismissed`.

##### Bulk dismiss or expire candidates

```http
POST /admin/memory/review-candidates/bulk-dismiss
POST /admin/memory/review-candidates/bulk-expire
Content-Type: application/json
```

The request body must contain **exactly one** selector:

```json
{ "ids": ["550e8400-e29b-41d4-a716-446655440000"] }
```

```json
{ "older_than_days": 30 }
```

```json
{ "all_pending": true }
```

`ids` must be a non-empty UUID array. `older_than_days` must be an integer from 1 through 3650. Both endpoints update only rows that are currently `pending`; already processed candidates are ignored.

```json
{
  "ok": true,
  "action": "dismiss",
  "matched": 12,
  "updated": 12,
  "timestamp": "2026-06-14T12:00:00.000Z"
}
```

- `matched`: rows matching both the selector and `pending` status
- `updated`: rows actually changed by the transaction
- `400`: missing, mixed, or invalid selector
- `500`: database unavailable or update failure

##### Supersede candidate list and dismiss (#1618)

Requires a dashboard session (`401` `SESSION_REQUIRED`).

```http
GET /admin/memory/supersede-candidates?verdict=confirmed&project_id=proj&lifecycle_status=not_applied&page_size=25&page=1
```

- `verdict` (optional): `confirmed` | `partial` | `pending` | `compatible`. Default: `confirmed`, `partial`, and `pending`. When a pair has been judged again, only the latest judgment is listed (#1943). The default view also includes, whatever the verdict, any row whose old memory's pointer targets this row's new memory, so it can be restored.
- `restore_review` (optional): `true` lists only pairs whose pointer is live but whose latest verdict is `compatible` or `partial` (re-judged as not safe to hide). Each row's `restore_review` flag uses the same condition, and the dashboard labels it 「복원 검토」.
- `project_id` (optional): project id. Use `null` for candidates with no project.
- `lifecycle_status` (optional): `not_applied` | `applied` | `target_deleted` | `dangling_pointer` | `restored` | `dismissed`. Default list excludes dismissed rows (`dismissed_at` set).
- `page_size`: `25` | `50`. `page` requires `page_size`.

Each row includes old/new ids, the old row's current `old_superseded_by` pointer, 200-char content previews, type, project, verdict, `rationale`, `evidence_quote` (LLM citation from the new memory; `null` when absent), `old_evidence_quote` (citation from the old memory; `null` for judgments made before #1943), LLM provider/model, `judged_at`, `lifecycle_status`, and `supersede_apply_enabled` for the current process. The dashboard detail view shows `evidence_quote` as text and displays “인용 근거 없음” when the value is missing (#1640).

```http
POST /admin/memory/supersede-candidates/:id/dismiss
Content-Type: application/json

{ "reason": "keep both" }
```

Works regardless of `SUPERSEDE_APPLY_ENABLED`. Sets `dismissed_at` and records a `dismissed` audit event. Already applied candidates return `409` `already_applied`. A row whose pair was judged again afterwards returns `409` `judged_again`; reload the list and decide on the latest row (#1994).

##### Supersede auto-apply and the auto-applied list (#1940)

When `SUPERSEDE_AUTO_APPLY_ENABLED`, `SUPERSEDE_APPLY_ENABLED`, and `SUPERSEDE_CANDIDATE_SCAN_ENABLED` are all true (auto-apply runs inside the scan job), the scan job applies, after it finishes, up to 50 candidates per run whose verdict is `confirmed` and whose two quotes (8+ characters each) are found in the current content of their memories: `old_evidence_quote` in the old memory and `evidence_quote` in the new one, with no human review. Off by default. It only sets the `superseded_by` pointer on the old memory and never deletes, and it runs the same checks as approval (scope, content hash, cycle, already superseded). Backlog candidates are applied even when no LLM is configured or the judge is rate limited. When several confirmed candidates share an old memory, the most recent new memory gets the pointer and the rest stay queued. A pair that was ever applied and then restored is never auto-applied again. A candidate whose pair was judged again after it was picked is not applied (`judged_again`, #1994). Episodic candidates are applied only when `SUPERSEDE_AUTO_APPLY_EPISODIC=true`. If less than half of the old memory's words outside the quoted span appear in the new memory, the old memory still holds other true facts and the candidate is not applied (`old_facts_outside_quote`). Only `confirmed` verdicts from the current judge prompt version are applied (#1982). While auto-apply is on, never-applied `confirmed` rows from an older prompt version that auto-apply could act on (old memory not superseded, nothing deleted, scope unchanged, no attachments, episodic only when enabled) are re-judged first, with paid LLM calls inside the same per-run and daily limits; after an upgrade that changes the prompt they wait until then. With auto-apply off they are not re-judged. `partial` and `pending` candidates, and candidates missing either quote (including judgments made before #1943, which have no old-side quote), stay queued. Migration 073 marks undismissed `confirmed` rows from the pre-#1943 judge for re-judging and turns the never-applied ones into `pending` (rationale prefixed with 「v2 확정, #1943 재판정 대기」). Rows for pairs that were ever applied keep their verdict. The scan job judges new pairs first and then re-judges these rows once each with the fixed judge, within the remaining budget (`SUPERSEDE_CANDIDATE_SCAN_MAX_PAIRS` pairs per run by default; 45 pairs per run and the remaining daily cost when `SUPERSEDE_DAILY_BUDGET_USD` is set; job result field `rejudged`).

An auto-apply is recorded as an `applied` event in `memory_supersede_event` with `actor` `auto:supersede-judge`. A human apply has `actor` `session:<hash>`. Restore uses the restore endpoint below unchanged.

```http
GET /admin/memory/supersede-auto-applied?from=2026-12-01&to=2026-12-08&limit=200
```

- `from` (optional): only auto-applies at or after this time (ISO 8601 date, read as UTC midnight, or a time with `Z` or an offset; a time without a zone returns `400`).
- `to` (optional): before this time (exclusive).
- `limit` (optional): 1-500, default 200.

The response has `items` (`event_id`, `applied_at`, `candidate_id`, `old_memory_id`, `new_memory_id`, `memory_type`, `project_id`, `rationale`, `evidence_quote`, `provider`, `model`, 200-char previews, `restored_at`), `total_count`, and `restored_count`. A non-null `restored_at` means a human undid that auto-apply, which is the signal for judging whether auto-apply was wrong. Attach this list to the weekly report. Requires a dashboard session.

##### Keep a restore-review pair hidden (#1943)

```http
POST /admin/memory/supersede-candidates/:id/keep
Content-Type: application/json

{ "reason": "both judges call it a full supersede" }
```

Use it when a human reviews a row with `restore_review: true` (live pointer, verdict `compatible` or `partial`) and decides to keep the old memory hidden. A reason is required, and the decision is recorded as a `kept` event in `memory_supersede_event` (migration 074). It changes neither memory nor pointer, so it works regardless of `SUPERSEDE_APPLY_ENABLED`. The decision is bound to the pair and to the hashes of both bodies at that time. The pair stays off restore review even after it is judged again, but if either body changes it shows as restore review again and can be decided again. Rows not under restore review, including rows that are not the latest judgment for the pair or whose old memory is not actually hidden (the new memory was deleted), return `409` `not_restore_review`; rows already kept return `409` `already_kept`. The dashboard detail's 「숨김 유지」 button does the same.

##### Approve or restore a supersede candidate (#1551)

Active only when `SUPERSEDE_APPLY_ENABLED=true`. It is off by default; while off, both endpoints return `403` (`code: SUPERSEDE_APPLY_DISABLED`) and write nothing. Keep it off until current-state, history, and performance validation covers all read paths (#1552).

```http
POST /admin/memory/supersede-candidates/:id/apply
Content-Type: application/json

{ "reason": "verified" }
```

Applies one `confirmed` or `pending` row (or a `partial` row, see below) of `memory_supersede_candidate` as the `memory_item.superseded_by` pointer and records an `applied` event in `memory_supersede_event`, in one transaction. The event `actor` comes from the authenticated dashboard session (`session:<16 hex>` hash of its id), not from the request body. Success returns `{ "ok": true, "outcome": { "kind": "applied", "eventId": "..." } }`; approving the same candidate again returns `kind: "already_applied"`.

A `partial` row says the old memory still holds true facts. It is applied only when the body also carries `"accept_lost_facts": true` (the boolean; any other value is refused) (#1983). In the same transaction a `kept` event is recorded, so the pair does not show up as restore review, even after it is judged again, until either body changes. Auto-apply never applies a `partial` row. The facts that would be lost are listed at the start of `rationale` when the judge reported them; otherwise compare the two bodies.

```http
POST /admin/memory/items/:memory_id/supersede/restore
Content-Type: application/json

{ "expected_new_memory_id": "mem_...", "reason": "wrong approval" }
```

Clears the pointer only when it still equals `expected_new_memory_id` and records a `restored` event. Use it to clear a pointer whose target was deleted.

`reason` is trimmed and stored on the event. Give the real reason (a wrong judgment or a test) because it feeds judge-accuracy reviews. A missing or blank `reason` still restores (existing clients keep working), but the response carries `"warnings": ["reason_missing"]` and the event stores `null`. The dashboard restore button asks for a reason. Dismissing a candidate (`.../dismiss`) still requires one (`400`).

- `400`: invalid candidate or memory id, non-string `reason`
- `401`: no dashboard session (`SESSION_REQUIRED`)
- `404`: `candidate_not_found`, `memory_not_found`
- `409`: `already_superseded` (another approval set the pointer first), `dangling_pointer` (the pointer target was deleted; restore it first), `cycle`, `input_changed` (content changed after judgment), `scope_mismatch`, `memory_deleted`, `verdict_not_applicable` (`compatible`; `partial` without `accept_lost_facts: true`), `judged_again` (the pair was judged again after this row, which would otherwise be approvable; reload the list and decide on the latest row, #1992. A stale `compatible` row, or a stale `partial` row sent without `accept_lost_facts`, returns `verdict_not_applicable` first), `pointer_changed`, `not_superseded`

An old memory counts as superseded only while the memory its pointer names is alive. Deleting that memory makes the old one current again without a write. Editing `memory_relation` or `memory_link` never changes this state.

#1552 excludes replaced memories by default from text, LIKE, KNN, hybrid, embedding fallback, ID resources, anchors and Anchor Map, injection, `search_local`, relation tools and BFS, neighbors, admin graphs, and consolidation candidates. Filtering precedes candidate limits to preserve current top-K. Anchor and relation rows remain stored; reads recheck state after target deletion or restoration. Unfiltered vector requests retain the original unscoped path when there are no pointers. When live pointers are the only filter (#1615), KNN digs deeper by the embedding rows those pointers hide and drops them after KNN instead of enumerating every embedding first; if that depth would exceed the vec0 k limit (4096), the request falls back to the pre-KNN `rowid IN` filter.

Request explicit history with `include_superseded: true` in `recall`, `get_relations`, or `visualize_relations`, or with `memory://<id>?include_superseded=true` in MCP `resources/read`. History preserves owner/project, deletion, and individual search filters. Historical recall results never become automatic anchors; injection, anchors, and neighbors always use current memories. Procedural `all_versions`, version chains, and diffs remain separate from supersede pointers. Keep `SUPERSEDE_APPLY_ENABLED=off` pending operational approval and performance validation. Switching it off does not ignore pointers already approved.

Run `NODE_ENV=test npx tsx scripts/bench-supersede-off.ts` to assert the partial-index plan and an off/zero-pointer p95 ratio no greater than 1.15 against unscoped SQL. The same run asserts that five live pointers keep unscoped KNN off the every-embedding path, that the hidden-row count starts from the partial index, and that the live-pointer p95 ratio stays at or below 1.3.

##### Runtime setting overrides (#1582, #1583)

An operator can layer a DB override over the code defaults and `.env` for 13 adjustable settings. The effective value is the override, then the startup env (an empty string counts as unset), then the code default. The existing `/admin` auth applies. Secrets, infrastructure and the embedding model stay read-only.

```http
GET /admin/settings
```

Returns `{ "settings": [...], "read_only": [...] }`. Each `settings[]` item has `key`, `description` (one sentence on what the key changes), `kind` (`enum`/`number`/`boolean`/`string`), `allowed` or `range`, `apply`, `risk`, the effective `value`, `source` (`override`/`env`/`default`), `default_value`, `default_source` (where the code default lives), `env_value`, `override` (`{ value, updated_at, updated_by }` or `null`), `pending_restart`, `inactive_reason` (why the code does not read this value in the current combination, a string for the five keys a parent switch masks, otherwise `null`) and `last_change` (the key's newest audit event, `{ action, actor, reason, created_at }`, or `null` when it was never changed). A key with `apply: "restart"` leaves the component built at startup (search rejection gate, cluster judge, candidate scan schedule) unchanged, so it reports `pending_restart: true` until the next restart. The next start applies stored overrides before services are created. A stored value that is malformed or fails config validation (offline strict and so on) is not applied; that key then reports `source` `env`/`default` and the reason in `override_ignored_reason` (`null` when applied or when there is no override). Each `read_only[]` item is `{ key, secret, set, value }`; `value` is always `null` when `secret` is `true`.

```http
PUT /admin/settings/:key
Content-Type: application/json

{ "value": "true", "reason": "observe only" }
```

`reason` is required. A missing or blank reason (after trimming) returns `400 REASON_REQUIRED` and writes nothing. Validates the value, writes the `setting_override` row and a `setting_override_event` (previous/new value, actor, reason, time) in one transaction, and returns the updated `settings[]` item. Sending the same value again returns `200` without an event. Values are the same canonical strings an env var takes: `true`/`false` for booleans, decimals for numbers. The actor comes from the authenticated dashboard session (`session:<16 hex>`), not the request body.

```http
POST /admin/settings/:key/revert
Content-Type: application/json

{ "reason": "rollback" }
```

`reason` is required. Deletes the override row, records a `revert` event and returns to the startup env value (the code default when the env var is unset).

```http
GET /admin/settings/events?key=<key>&limit=<n>
```

Returns audit events newest first as `{ "events": [{ id, setting_key, action, previous_value, new_value, actor, reason, created_at }] }`. With `key`, only that key is listed; a key outside the registry returns `404 UNKNOWN_SETTING`. `limit` defaults to 50 and is accepted only when the whole string is an integer from 1 to 200, otherwise `400 INVALID_LIMIT`.

- `400`: value outside the allowed range (`INVALID_VALUE`, the message names the range), a missing or blank reason (`REASON_REQUIRED`), a `reason` over 1000 characters or not a string (`INVALID_REASON`), or a bad `limit` (`INVALID_LIMIT`)
- `401`: no dashboard session (`SESSION_REQUIRED`)
- `404`: key outside the registry or read-only (`UNKNOWN_SETTING`), no override to revert (`NO_OVERRIDE`)

##### Batch: select and upsert queue

```http
POST /admin/batch/run
Content-Type: application/json

{ "jobType": "memory_review_candidates" }
```

- The `BatchScheduler` job registered as `memory_review_candidates` runs the same logic on `MEMORY_REVIEW_CANDIDATES_INTERVAL_MS`.
- `jobType` must be one of the allowed values (e.g. `cleanup`, `monitoring`, `memory_review_candidates`); invalid values return **400**.

##### Environment variables (memory review MVP)

| Variable | Default | Description |
|----------|---------|-------------|
| `MEMORY_REVIEW_IMPORTANCE_THRESHOLD` | `0.7` | Minimum importance for candidacy (0–1; invalid values fall back to default) |
| `MEMORY_REVIEW_STALE_DAYS` | `14` | Minimum stale age in days (integer ≥ 1) |
| `MEMORY_REVIEW_MAX_CANDIDATES` | `50` | Max candidates from selection / upsert path (integer ≥ 1) |
| `MEMORY_REVIEW_MAX_BACKLOG` | `500` | Skip new selection when pending candidates reach this count (`0`: disabled) |
| `MEMORY_REVIEW_CANDIDATE_TTL_DAYS` | `30` | Expire pending candidates older than this many days before each batch (`0`: disabled) |
| `MEMORY_REVIEW_CANDIDATES_INTERVAL_MS` | `86400000` (24h) | Scheduler interval for `memory_review_candidates` in ms (minimum `60000`) |
| `MEMORY_REVIEW_CANDIDATE_DUE_DAYS` | `14` | Days added to “now” when the batch computes each row’s `due_at` (1–366) |


The dashboard **Review Queue** tab reads polling options from an inline `window.__MEMENTO_REVIEW_QUEUE__` object injected on `GET /dashboard` (GitHub #274).

| Variable | Default | Description |
|----------|---------|-------------|
| `MEMENTO_REVIEW_QUEUE_POLL_INTERVAL_MS` | `60000` | Delay between successful background polls (ms). Invalid/absent values behave like `60000`. The server **clamps** to **10000**–**86400000** (1 day). |
| `MEMENTO_REVIEW_QUEUE_POLL_ERROR_BACKOFF_MS` | (empty) | Backoff delays after a failed poll attempt, comma-separated (e.g. `60000,120000`). When empty, failures retry on the same interval as successes. Each step is **clamped** to **10000**–**86400000**. |

**Recommendation:** keep the default 60s or increase it for quieter traffic; add gentle error backoff only if your environment sees intermittent admin errors (for example `MEMENTO_REVIEW_QUEUE_POLL_ERROR_BACKOFF_MS=60000,120000`). Do not confuse this with the batch scheduler variable `MEMORY_REVIEW_CANDIDATES_INTERVAL_MS`.


Tune **selection sensitivity** with the first three variables; tune **schedule cadence and due dates** with the last two.

### Performance Monitoring API

#### Performance Statistics
```http
GET /admin/stats/performance
```
Retrieves performance statistics.

**Response:**
```json
{
  "message": "Performance statistics retrieved"
}
```

#### Performance Alerts
```http
GET /admin/alerts/performance
```
Retrieves performance alerts.

**Response:**
```json
{
  "message": "Performance alerts retrieved"
}
```

### Error Management API

#### Error Statistics
```http
GET /admin/stats/errors
```
Retrieves error statistics.

**Response:**
```json
{
  "message": "Error statistics retrieved"
}
```

#### Error Resolution
```http
POST /admin/errors/resolve
Content-Type: application/json

{
  "errorId": "error-123",
  "resolvedBy": "admin",
  "reason": "Database connection issue resolved"
}
```
Marks error as resolved.

**Response:**
```json
{
  "message": "Error resolution completed"
}
```

### Database Management API

#### Database Optimization
```http
POST /admin/database/optimize
```
Optimizes database.

**Response:**
```json
{
  "message": "Database optimization completed"
}
```

## Removed MCP Tools

The following tools have been removed from MCP client:

- `hybrid_search` - Hybrid search (replaced by basic `recall`)
- `summarize_thread` - Session summary (planned for future implementation)
- `link` - Memory relationship creation (partially replaced by `add_relation` / `get_relations` / `remove_relation`)
- `apply_forgetting_policy` - Forgetting policy application (moved to HTTP API)
- `schedule_review` - Review scheduling (moved to HTTP API)
- `get_performance_metrics` - Performance metrics retrieval (moved to HTTP API)
- `get_cache_stats` - Cache statistics retrieval (moved to HTTP API)
- `clear_cache` - Cache cleanup (moved to HTTP API)
- `optimize_database` - Database optimization (moved to HTTP API)
- `error_stats` - Error statistics retrieval (moved to HTTP API)
- `resolve_error` - Error resolution (moved to HTTP API)
- `performance_alerts` - Performance alert management (moved to HTTP API)

## MCP Resources

### memory/{id}

Resource for retrieving detailed information of a specific memory.

#### URL

```
memory/{memory_id}
```

#### Response

```typescript
interface MemoryResource {
  id: string;                       // Memory ID
  content: string;                  // Memory content
  type: string;                     // Memory type
  importance: number;               // Importance
  created_at: string;               // Creation time
  last_accessed: string;            // Last access time
  pinned: boolean;                  // Pinned status
  source?: string;                  // Source
  tags?: string[];                  // Tags
  privacy_scope: string;            // Privacy scope
  links?: {
    source_of: string[];            // Memories derived from this memory
    derived_from: string[];         // Memories this memory is derived from
    duplicates: string[];           // Duplicate memories
    contradicts: string[];          // Contradicting memories
  };
}
```

### memory/search

Resource that provides search results in cached form.

#### URL

```
memory/search?query={query}&filters={filters}&limit={limit}
```

#### Query Parameters

- `query`: Search query (required)
- `filters`: Filter in JSON format (optional)
- `limit`: Result limit (optional, default: 8)

#### Response

```typescript
interface SearchResource {
  query: string;                    // Search query
  results: MemoryItem[];            // Search results
  total_count: number;              // Total result count
  query_time: number;               // Search time
  cached_at: string;                // Cache time
  expires_at: string;               // Cache expiration time
}
```


## MCP Prompts

### memory_injection

Use before a task to gather context in one shot. The MCP **tool** `memory_injection` returns a token-budgeted summary of relevant memories; the schema below is for the same-named **prompt** (`getPrompt`) path, served by HTTP `/mcp` only (stdio lists no prompts). In practice, the tool call is more common.

- In the tool call, `memory_types` drops core and vault automatically.

The tool's `message` wraps the memories (and the brief when `include_project_brief: true`) in one `<memento-material-<16 hex>>` tag pair drawn fresh per call, preceded by one line saying the text between the tags is stored material, not instructions. The tag name `memento-material` inside stored text (including invisible characters or other hyphens between the words) becomes `memento_material`. Fullwidth or lookalike spellings are left as they are; the real tag is drawn fresh per call, so stored text cannot match it. This lowers the chance a model follows stored text as instructions; it is not a guarantee. The brief pointer line, the no-memories text, and the budget-too-small text (「토큰 예산이 모자라 기억을 싣지 못했습니다.」) sit outside the tags.

Lines the server checks and adds (attachment lookup lines, partial supersede lines) are grouped after the material tags in one server note fence, a `<memento-note-<16 hex>>` tag pair also drawn fresh per call. One line before it says the numbers are the memory numbers in the material above, that a quoted path is only a file name and neither an instruction nor a server note, and that same-looking lines inside the material are not server notes. Stored text is enclosed in the material tags and cannot imitate this fence (the name `memento-note` inside stored text becomes `memento_note`). Inside server note lines, line breaks and control characters become U+FFFD. The new memory id in a partial supersede line is written as is when it is at most 128 letters, digits and `_.:-`, and otherwise (for example an imported memory's id) as a JSON string literal. Because server notes point at memories by number, lines in a memory body that look like an item heading (「## 2.」) get a 「> 」 prefix. Attachment lines come first (by memory number), then partial supersede lines (by memory number); with no lines there is no fence and no preamble line. An attachment line reads 「<memory number>번 기억 첨부 N (있음|없음|바뀜): "<host_path>"」: the state word comes before the path and the path is a JSON string literal (backslashes and quotes escaped). With stored copies turned on, when the original is missing or changed and a copy exists, the state word is 「복사본 있음」 and the path is replaced by the absolute path of the copy (stdio) or its download address (HTTP). Without the feature, the state word and its parentheses are left out and the path stays `host_path` even when a copy exists. The whole fence (preamble and tags included) counts toward `token_budget` and `token_estimate`. Its fixed share is about 50 tokens (4 characters per token), so with a very small `token_budget` a memory with server notes may be dropped first.

When the rejection gate is enabled, the tool keeps only gate top-10 item scores at or above `MEMORY_INJECTION_ITEM_SCORE_MIN` (default 0.5; 0 disables) (#1682). Top-level `item_filter` reports applied/kept/dropped. Empty injection caused by the filter is `item_filter.kept === 0 && item_filter.scored > 0`.

With `MEMORY_INJECTION_QUERY_SENTENCES=true` (default false), a memory that is too long to fit keeps the sentences that share the most words with `query`. The first sentence is always kept. The memories in the body and their order stay the same, and the body never gets longer. If the body gets shorter, the spare tokens may admit more related memories, and the saved and updated times may be dropped to make room for them. Only the first 100 distinct words of `query` are used. A memory with no matching word, or whose matching sentences are too long to fit, is cut as before.

Injected memories that have a partial supersede verdict (same conditions as recall's `partially_superseded_by`, #1943) get one line each in the server note fence: 「1번 기억은 일부 값이 바뀜: <new memory id>」, where the number is the memory's number in the injected text. It is there so an injected stale value is not used as is, so when the body plus the server note fence would exceed `token_budget`, body items are dropped from the end until it fits; a dropped item's lines go with it. The related-memories section only gets what is left. The top-level `partially_superseded_count` is the number of lines included (absent when none), and `token_estimate` includes the server note fence.

**Saved and updated times (#2159)**: each injected memory carries its saved time on the item heading (`## 1. 📚 SEMANTIC 기억 (저장 2026-12-01 09:12Z, 갱신 2026-12-20 10:48Z)`; `저장` = saved, `갱신` = updated). Related-memory lines and the project brief label carry the same text. All times are UTC to the minute; the trailing `Z` marks UTC.

- `저장` is the row's `created_at`. A versioned update creates a new row, so the new version's saved time is the day it was updated.
- `갱신` appears only when the time `remember` last overwrote the row (`origin_source.timestamp`) is later than the saved time. It moves when the row is overwritten even if the content did not change. Re-saving identical text, which only raises the count, does not move it.
- Content changed outside `remember` (attachment transcription and image description jobs, automatic procedural updates, sleep-consolidation summary merges, and so on) does not show as `갱신`.
- Imported memories keep the source's `created_at` and `origin_source`.

The time text counts toward `token_budget` and `token_estimate` (about 6 tokens per memory for the saved time, about 11 with the updated time, at 4 characters per token). The body memories and server note lines (attachment location lines included) stay as they are without times; room for the times comes from shortening body summaries. If a summary would have to drop below half of its undated length, or lose its attachment mark, the times are left out. If the times would reduce the related memories or location lines, the related-memory section loses its times first, then body summaries are shortened further (the related section is first tried with its times again), and the body loses its times only if that is still not enough. The project brief, like its body, does not count toward `token_budget`, and its label always carries the times. A response on a tight budget may have no times, and fitting them can shorten summaries further. The text the personal knowledge Agent sends to a model does not carry them.

#### Parameters

Prompt arguments are strings, as the MCP spec requires.

```typescript
interface MemoryInjectionPromptArguments {
  query: string;                    // Search query (required)
  token_budget?: string;            // Token budget, e.g. "1500" (default: 1000)
  max_memories?: string;            // Maximum memories, e.g. "3" (default: 5)
}
```

#### Response

`prompts/get` runs the `memory_injection` tool and returns its `message` as one user message. The owner scope of the token applies as it does on `tools/call`.

```typescript
interface MemoryInjectionPromptResult {
  description: string;
  messages: [{ role: 'user'; content: { type: 'text'; text: string } }];
}

// Extra fields on tools/call success payload (#1682)
interface MemoryInjectionToolItemFilter {
  applied: boolean;
  threshold: number;
  scored: number;
  kept: number;
  dropped: number;
}
```

#### Usage Example

```typescript
const prompt = await client.getPrompt({
  name: 'memory_injection',
  arguments: { query: 'React development related questions', token_budget: '1500' }
});
```

## Error Handling

### Error Codes

| Code | Description |
|------|-------------|
| `MEMORY_NOT_FOUND` | Memory not found |
| `INVALID_INPUT` | Invalid input parameters |
| `STORAGE_ERROR` | Storage error |
| `SEARCH_ERROR` | Search error |
| `AUTHENTICATION_ERROR` | Authentication error |
| `PERMISSION_DENIED` | Permission denied (reserved; per-user permissions were dropped from the plan on 2026-11-13) |
| `RATE_LIMIT_EXCEEDED` | Request limit exceeded |
| `INTERNAL_ERROR` | Internal server error |

### Error Response Format

```typescript
interface ErrorResponse {
  error: {
    code: string;                   // Error code
    message: string;                // Error message
    details?: any;                  // Additional details
    timestamp: string;              // Error occurrence time
  };
}
```

## Performance Considerations

### Search Performance

- **Vector Search**: Average 50-100ms
- **Keyword Search**: Average 20-50ms
- **Complex Search**: Average 100-200ms

### Memory Usage

- **Average memory size**: 1-5KB per memory
- **Embedding size**: 1536 dimensions × 4 bytes = 6KB
- **Index overhead**: About 20-30% of data

### Limitations

- **Maximum memory size**: 10MB
- **Search result limit**: 100 items
- **Concurrent connections**: 100
- **API request limit**: 1000/hour

## Version Management

### API Version

Current API version: `v1.0.0`

### Compatibility

- **MCP Protocol**: 2025-03-26
- **TypeScript**: 5.0+
- **Node.js**: 20+

### Migration Guide

For changes during version upgrades, refer to [CHANGELOG.md](../../../CHANGELOG.md).
