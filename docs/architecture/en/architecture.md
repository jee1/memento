# Memento Architecture

## Why Memento

AI agents are stateless by default. When a conversation ends, everything that happened inside it disappears. Memento fills that gap. It models human memory — working memory, episodic memory, semantic memory, and procedural memory — so agents can accumulate experience across sessions.

The interface is MCP (Model Context Protocol). An agent calls tools like `remember`, `recall`, or `forget`, and Memento handles the rest.

---

## Package Structure

Canonical package list, workspace edges, and MCP tool registration live in [agent architecture](../../agents/architecture.md). This page keeps narrative only.

**`packages/memento-server`** exposes `@memento/core` over MCP (stdio and related) and the HTTP admin server. **`@jee1/memento-client`** is the remote client and does not depend on core. **`@jee1/memento-assistant`** depends on client. **`@memento/agent-integration`** holds hooks/contracts (private); server consumes it.

---

## The Journey of a Memory

Trace what happens when the `remember` tool is called:

1. **Receive**: The MCP server (stdio or HTTP) receives a JSON-RPC request and routes it through `tools.routes.ts`.
2. **Execute**: `executeTool('remember', params, context)` → `RememberTool.execute()`. Telemetry context is automatically set from `owner_id`/`agent_id`.
3. **Immediate write**: A record is inserted into `memory_item` and the **response is returned immediately**. No downstream processing is awaited.
4. **Queue job**: If the memory is episodic, `BatchScheduler.addJob()` registers a triple-extraction job in the queue.
5. **Background refinement**: A batch worker later extracts Subject–Predicate–Object triples and updates the relation graph.

This "write immediately, refine later" pattern is the heart of Memento's **async augmentation pipeline**. Agents get fast responses; enrichment converges in the background.

---

## Domain Structure

Domains under `memento-core/src/domains/` are vertically isolated. Each owns its services, repositories, and tools.

### memory

The CRUD home for memories. Tools `remember`, `recall`, `pin`, `unpin`, `forget`, and `feedback` operate here.

Four memory types, with different TTLs:

| Type | TTL | Purpose |
|------|-----|---------|
| `working` | Soft-deleted after 48 hours | Current task context, transient info |
| `episodic` | Forget score decides after 30 days unused | Past conversations and events |
| `semantic` | Forget score decides after 180 days unused | Knowledge, facts, rules |
| `procedural` | Forget score decides after 90 days unused | Repeatable workflows |

As episodic memories accumulate, triple extraction distills them into semantic memories and sleep consolidation links similar ones (or, with `CONSOLIDATION_MODE=summarize`, summarizes them into semantic memories). Deletion follows a soft-delete (`is_deleted = true`) then hard-delete cycle.

### search

Hybrid search engine. FTS5 text search and vector search run in parallel; their scores are merged and ranked.

**Ranking formula** (`config/ranking-weights.toml`):
```
S = α·relevance + β·recency + γ·importance
  + ζ_fb·(feedback_norm − 0.5)
  + θ·process_attribute_fit
```
Weights: α=0.45, β=0.20, γ=0.20, ζ_fb=0.05, θ=0.10.

The `relevance` slot combines vector similarity (0.4), BM25 score (0.3), tag matching (0.2), and title hit (0.1). MMR (Maximal Marginal Relevance) then ensures result diversity.

### embedding

Multiple embedding providers are supported. `EmbeddingProviderFactory` selects the appropriate provider based on environment configuration:

| Provider | Notes |
|----------|-------|
| **TF-IDF** | Local, no external API. Default. |
| **minilm** | Provider value for the local embedding model (multilingual-e5-small-ko-v2, 384 dims). |
| **OpenAI** (`text-embedding-3-small`) | Requires API key, 1536 dimensions. |
| **Gemini** | Google Gemini embeddings. |

Embeddings are stored in the `memory_embedding` table and indexed by sqlite-vec for approximate nearest-neighbor (ANN) search.

### forgetting

`ForgettingPolicyService` cleans up expired memories. The forget score uses an exponential decay function over age, importance, and usage frequency. Pinned memories are excluded from deletion. `BatchScheduler` runs cleanup every 24 hours.

### anchor

Three-slot context anchors (A/B/C). Pin a memory to a slot, and `search_local` searches the relation graph around that anchor — narrowing recall to what's contextually relevant right now.

Anchors persist in the database and are automatically restored after server restart. Each agent can have an independent anchor map via `owner_id`.

### relation

> **Removed (#1237, 2026-10-03)** — `extract_triples`, automatic triple extraction, and the `kg_triple` schema were removed (#1230, #1235).

Manages relationships between memories via the **`memory_link` table** (explicit typed relationships: `cause_of`, `derived_from`, `duplicates`, `contradicts`, `version_of`). After `remember`, asynchronous **relation extraction** (`RelationExtractor`) may propose links via LLM.

### procedural

Versioned procedural memory. Multiple versions of the same workflow share a `version_series_id`. Use `remember_procedure` to save a new version, `procedural_diff` to compare versions, and `procedural_rollback` to revert.

### consolidation

The **Sleep Consolidation** service groups similar episodic memories. `SleepConsolidationService` runs every hour. By default (`CONSOLIDATION_MODE=link`) it only links similar episodic memories with `REFERENCES` relations and writes no summary. With `CONSOLIDATION_MODE=summarize` it uses an LLM to condense key facts into semantic memory. It is named after the human mechanism by which short-term memories consolidate into long-term ones during sleep.

### monitoring

Three monitoring layers:

- **`ErrorLoggingService`**: structured error logging with LOW/MEDIUM/HIGH/CRITICAL severity and categories (DATABASE, NETWORK, VALIDATION, etc.).
- **`PerformanceMonitor`**: generates memory, CPU, database-size, and query-time alerts in one monitor-owned store. `get_telemetry_summary` reads that same lifecycle state; the notification service emits delivery events without copying alerts. (A `performance_alerts` tool module exists but is not registered in `tools/index.ts` `coreTools`.)
- **`FailureDetector` + `ReflexionWorker`**: detect repeated failure patterns; `MetaMemoryIntrospectionService` identifies low-confidence memories to support self-correction.

### telemetry

Tracks tool calls and memory access patterns. `TelemetryService` isolates context per `owner_id`/`agent_id` to provide per-agent usage statistics. Queryable via the `get_telemetry_summary` tool or the HTTP admin API.

The `rejection_gate_drift_check` job records whether the rejection gate threshold still holds as a `memory.search.gate_drift` event (`extra_data`). The verdict fields are:

- `alert`: true when `scale.alert` is true or `band.outcome` is `alert`. It signals that a re-measurement is due and never changes the threshold.
- `scale`: `alert` when the active memory count (`n_items`) reaches twice the active baseline N (`baseline_n_items`). A baseline captured on an empty database (N 0) reports `status` `disabled_zero_baseline` and turns this rule off while that baseline is active (otherwise `active`).
- `band.outcome`: `ok` when last ISO week's rejection rate sits within the reference rate ± `max(3 sigma, knee mass)`, `alert` when outside. `insufficient_n` when the week has fewer than 100 decided queries, `reference_pending` when the active baseline has no reference distribution yet. `band.reference_window_closed` is false while the reference window (7 days from the measurement time) is still open; true with `reference_pending` means the window closed with fewer than 100 decided queries and the reference stays empty for that baseline.

Baselines accumulate in the append-only `rejection_gate_baseline` table (migration 066). `search_quality.gate_drift` in `get_telemetry_summary` shows the latest verdict and the active baseline. Baselines and verdicts are global, so `gate_drift` appears only in a global (not owner-scoped) summary.

After a deploy that changes the judge input or model, rebaseline with `POST /api/v1/maintenance/rejection-gate-baseline` (threshold unchanged, operator token only). The reference fills 7 days later; until then the verdict is `reference_pending`. A rebaselined row has `source` `measurement` with an empty `label_set_id`, which tells it apart from a label-pack measurement. Each call adds a row and reopens the reference window, replacing a reference that was already filled. The scale alert baseline (N) does not change: the row carries the N of the previous baseline at the same threshold. If you re-measured the threshold, change the threshold to record a new baseline. A rebaseline in the middle of a week leaves verdicts from before it in that week's check.

---

## MCP Tools

Do not hard-code tool counts here. Canonical registration and default exposure (`MEMENTO_TOOLSET=core`) are in [agent architecture](../../agents/architecture.md), `packages/memento-core/src/tools/index.ts`, and the `toolset-surface.spec.ts` snapshot.

---

## BatchScheduler and the Background Pipeline

`BatchScheduler` manages these recurring jobs. Each job has its own timeout and retry policy. All jobs can be triggered manually via the HTTP admin API (`/admin/batch/run`).

| Job | Default Interval | Role |
|-----|-----------------|------|
| `cleanup` | 24 hours | Delete TTL-expired memories (forgetting policy) |
| `monitoring` | 5 minutes | Collect performance metrics |
| `healthcheck` | 5 minutes | Check scheduler and DB health |
| `sleep_consolidation_batch` | 1 hour | Link similar episodic memories (default); distill into semantic memories with `summarize` |
| `quality_measurement_batch` | 24 hours | Measure memory quality metrics |
| `memory_review_candidates` | 24 hours | Refresh spaced-repetition review queue |
| `meta_memory_introspection` | 6 hours | Identify low-confidence memories |
| `log_rotation` | 24 hours | Rotate log files |
| `telemetry_cleanup_batch` | 24 hours | Purge old telemetry data |
| `forgetting_event_cleanup_batch` | 24 hours | Purge old forgetting events |
| `job_run_cleanup_batch` | 24 hours | Purge old `job_run` rows |
| `anchor_auto_refresh` | 6 hours | Refresh anchors (`ANCHOR_AUTO_REFRESH_ENABLED`) |
| `embedding_reconciliation` | 24 hours | Rebuild missing or stale embeddings |
| `rejection_gate_drift_check` | 24 hours | Record the rejection gate drift verdict as a `memory.search.gate_drift` event (no LLM call; skipped while the gate is off) |

A process that runs the HTTP server also runs `agent_session_sweep`. At startup and then every 15 minutes it closes agent sessions with no event for longer than `MEMENTO_AGENT_SESSION_ABANDONED_TTL_MS` (default one day) as `ABANDONED` and writes their session summary memories. It closes and summarizes sessions 16 at a time and serves other requests between batches. `POST /api/v1/agent/retention:enforce` sweeps the same way. Like the WAL checkpoint, it runs even when batch jobs are turned off.

Pass these exact names, or `agent_session_sweep`, as `jobType` to `/admin/batch/run`; any other name returns 400 `Invalid or unknown jobType`. The registered list lives in `infrastructure/scheduler/batch-scheduler/batch-scheduler-job-runners.ts` and the default intervals in `batch-scheduler-default-config.ts`.

---

## Database

Memento currently uses **SQLite (better-sqlite3)** as its sole storage. WAL mode provides concurrent read performance. `WalCheckpointScheduler` periodically checkpoints the WAL file; `DatabaseLockMonitor` watches for lock contention.

Key tables:

| Table | Purpose |
|-------|---------|
| `memory_item` | All memories — type, content, importance, tags, embeddings metadata, triple fields, version fields |
| `memory_tag` / `memory_item_tag` | N:N tag relationship |
| `memory_link` | Explicit typed relationships between memories |
| `memory_embedding` | Vector embeddings (sqlite-vec ANN) |
| `memory_item_fts` | FTS5 full-text search index (virtual table) |
| `anchor` | Persisted context anchors (migration 004) |
| `meta_memory_stats` | Per-memory recall success/failure statistics |
| `telemetry_events` / `telemetry_daily_metrics` | Telemetry data (migration 027–028) |
| `rejection_gate_baseline` | Append-only record of the conditions under which the rejection gate threshold was measured (migration 066) |
| `memory_review_candidate` | Spaced-repetition review queue (migration 033) |
| `kg_triple` | Deduplicated Knowledge Graph triples extracted from episodic memories (migration 018) |

Schema changes are managed by numbered migration scripts in `packages/memento-core/src/infrastructure/database/sqlite/migration/migrations/`. The canonical DDL source is `schema.sql`.

PostgreSQL, Redis, and Kubernetes-based multi-tenant scaling is not implemented and was dropped from the plan by the 2026-11-13 direction decision ([DIRECTION.md](../../DIRECTION.md), Korean only). The earlier plan stays as history in [Memento-Milestones.md](../../reference/en/Memento-Milestones.md).

---

## Service Initialization Order

When the server starts, `initializeServices(db)` initializes services in this order:

1. **Search + embedding**: `HybridSearchEngine`, `MemoryEmbeddingService`, `ForgettingPolicyService`, `DatabaseOptimizer`
2. **Structured logging**: `ErrorLoggingService`
3. **Anchor stack**: `VectorSearchEngine`, `AnchorManager`
4. **Failure detection**: `FailureDetector`, `ReflexionWorker`
5. **Monitoring schedulers**: `PerformanceMonitor`, `WalCheckpointScheduler`, `DatabaseLockMonitor`, `RuntimeDiagnosticsLogger`
6. **Meta + consolidation**: `WriteCoalescingManager`, `ConsolidationScoreService`, `MetaMemoryService`
7. **Batch pipeline**: `BatchScheduler`, `TelemetryService`, `RelationGraph`, `SleepConsolidationService`, `IntrospectionScanCache`
8. **Runtime diagnostics sampler**: bootstrap event recording

The MCP server begins accepting requests only after all services are ready.

---

Related docs:
- [Async Augmentation Pipeline](./async-augmentation-pipeline.md)
- [Database Design](./database-design.md) (stub — see [Korean version](../ko/database-design.md))
- [Database ERD](../ko/database-erd.md)
