# LLM Provider Configuration Guide

## Why Memento Needs an LLM

Memento does more than store and retrieve memories. When a new memory is saved, the system extracts semantic relationships with existing memories. If configured, episodic memories are consolidated into semantic knowledge over time. Procedural memories are analyzed when versions change. All of this intelligent processing relies on an LLM.

The LLM provider (used for reasoning and text generation) is configured independently from the embedding provider (used to convert text into vectors). You can, for example, use local minilm for embeddings while relying on Ollama for relation extraction and consolidation.

## Basic Configuration

Set the `LLM_PROVIDER` environment variable to choose your LLM provider.

```bash
LLM_PROVIDER=auto   # default
```

Valid values are `openai`, `gemini`, `ollama`, and `auto`. When set to `auto`, Memento automatically selects the first available provider based on a priority order.

## Provider-Specific Settings

### Ollama (local, free)

Ollama is an open-source LLM runtime that runs locally without API costs.

```bash
LLM_PROVIDER=ollama
OLLAMA_BASE_URL=http://localhost:11434   # default
OLLAMA_MODEL=llama3                      # default
```

Before using Ollama, start the daemon with `ollama serve` and download a model with `ollama pull llama3`. Memento verifies the connection at startup by sending a GET request to `OLLAMA_BASE_URL/api/tags`. If the connection check fails, a warning is logged and fallback is triggered.

### OpenAI

```bash
LLM_PROVIDER=openai
OPENAI_API_KEY=your_api_key_here
OPENAI_LLM_MODEL=gpt-4o-mini   # default
```

`OPENAI_LLM_MODEL` is for LLM inference only and is separate from `OPENAI_MODEL`, which controls the embedding model.

### Gemini

```bash
LLM_PROVIDER=gemini
GEMINI_API_KEY=your_api_key_here
GEMINI_LLM_MODEL=gemini-flash-latest   # default
```

`GEMINI_LLM_MODEL` is for LLM inference only and is separate from `GEMINI_MODEL`, which controls the embedding model.

### Anthropic (Claude, #1840)

```bash
LLM_PROVIDER=anthropic
ANTHROPIC_API_KEY=sk-ant-...
ANTHROPIC_LLM_MODEL=claude-haiku-5-5   # default
```

Only supersede candidate judging and procedural extraction use Claude. Judging uses structured output (verdict, rationale, evidence quote), with adaptive thinking and effort `medium`. Thinking tokens count against the output limit, so judging uses a 4,000-token limit. Selecting `anthropic` builds no other provider client. A missing key or a failed call never falls back to OpenAI, Gemini or Ollama: supersede judging retries on the next scan and procedural extraction uses the rule-based extractor. Relation extraction's chat path, consolidation summaries and the personal agent do not use `anthropic` (relation extraction ends with no available provider). Select it with the global `LLM_PROVIDER` only; the per-job overrides (`LLM_PROVIDER_PROCEDURAL` and others) reject `anthropic` with a warning. By default the scan runs once a day and judges only `SUPERSEDE_CANDIDATE_SCAN_MAX_PAIRS` pairs (default 20), which costs almost nothing (about 0.01 USD a day). With about 120 new memories a day there are about 350 new pairs, so 20 pairs sees only a part of them. To judge more, set `SUPERSEDE_DAILY_BUDGET_USD` (dashboard settings tab or environment variable; a changed value is read once at start together with the scan interval and applies from the next start, including a change or clear made on the tab). Once set, the scan runs every hour, judges at most 45 pairs per run, and ends without judging once the last 24 hours of cost reach the limit. The limit counts dollars only for a model with a known price (`claude-haiku-5-5`); a model without one (Gemini, OpenAI, Ollama) judges `SUPERSEDE_CANDIDATE_SCAN_MAX_PAIRS` pairs per 24 hours. Within a scan, same-target candidates (pairs that meet the same near-duplicate conditions as save time, recomputed by the scan, and that the merge judge rejects) are judged first and the rest after them; same-target candidates are included even outside the top 3 old memories per new memory. In the scan summary (job_run details), `priorityPairs` is the number of priority pairs built and `priorityJudged` the number judged in that run. Priority pairs are only searched among each new memory's top 8 most similar memories, and the per-run judging cap is unchanged. Same-target candidates use at most half of the per-run cap (rounded up) (`priorityCapped` counts the ones left for the next run). Pairs whose reply cannot be parsed are counted per input (prompt version, provider, model and both contents) in `memory_supersede_judge_failure` and skipped after two failures (`skippedFailed`, rejudge-requested pairs included); switching the model retries them. A first-time parse failure counts toward the consecutive-failure breaker (3); a repeat failure of an already failed pair does not, and a run stopped by the breaker does not raise repeat counts. On the Gemini free tier (20 requests a day), lower `SUPERSEDE_CANDIDATE_SCAN_MAX_PAIRS` to 5.

| Limit | Max judged per day | Max cost per month | Typical cost per month |
|---|---|---|---|
| 0.10 USD | about 190 pairs (about half of new pairs) | 3.00 USD | 3.00 USD (always at the limit) |
| 0.25 USD | about 480 pairs | 7.50 USD | about 5.5 USD |
| 0.50 USD | about 960 pairs | 15.00 USD | about 5.5 USD (larger than a normal day needs; useful to clear a backlog quickly) |

Assumptions: about 350 new pairs a day (about 120 new memories a day, the 7-day average on a production copy is 354 pairs), about 0.0005 USD per pair (`claude-haiku-5-5`, 0.10 USD per million input tokens and 0.50 USD per million output tokens, about 2,700 input and 500 output tokens per pair), 30 days a month. With 50 new memories a day the pairs and the cost halve.

### auto (automatic selection)

With `LLM_PROVIDER=auto`, Memento selects the first available provider in this priority order:

1. OpenAI — selected if `OPENAI_API_KEY` is present
2. Gemini — selected if OpenAI is unavailable and `GEMINI_API_KEY` is present
3. Ollama — tested for connectivity if neither cloud provider is available

## Environment Variable Priority

When the same variable is set in multiple places, the following priority applies:

1. Runtime environment variable (set via `export LLM_PROVIDER=...`)
2. Value in the `.env` file
3. Code default (`auto`)

## Per-Use-Case Model Overrides

Memento uses LLMs in three distinct contexts: relation extraction, procedural memory processing, and episodic-to-semantic consolidation. You can assign a different model to each context, which allows you to balance cost and quality — for example, using an inexpensive small model for relation extraction while reserving a more capable model for consolidation.

```bash
# Per-use-case model overrides (all optional)
LLM_MODEL_RELATION_EXTRACTION=   # relation extraction between memories
LLM_MODEL_PROCEDURAL=            # procedural memory processing
LLM_MODEL_CONSOLIDATION=         # episodic → semantic consolidation
```

Consolidation calls the summary LLM only with `CONSOLIDATION_MODE=summarize`. The default, `link`, only links similar memories and does not use `LLM_MODEL_CONSOLIDATION`. The cluster judge, `CONSOLIDATION_JUDGE=typesafe`, is a separate setting: when it is on, `link` also calls the external judge model.

When set, these values take precedence over the provider's default model (`OPENAI_LLM_MODEL`, `GEMINI_LLM_MODEL`, or `OLLAMA_MODEL`) — **only while the runtime provider still equals the bound provider** (see binding rule below). The resolution order for any given LLM call is:

1. The corresponding `LLM_MODEL_*` variable (if set and bound provider matches runtime)
2. The provider's default model variable (`OPENAI_LLM_MODEL`, etc.)
3. The code's hardcoded fallback (gpt-4o-mini, gemini-flash-latest, llama3)

Empty or whitespace-only `LLM_MODEL_*` values are treated as unset.

## Per-Job Provider Overrides

For the three batch jobs — relation extraction, procedural extraction, and consolidation — you can prefer a different provider than the global `LLM_PROVIDER`. (Personal-agent and embedding stay on their existing axes.)

```bash
# Per-job provider overrides (optional; unset/empty → global LLM_PROVIDER)
LLM_PROVIDER_RELATION_EXTRACTION=     # openai | gemini | ollama | auto | typesafe
LLM_PROVIDER_PROCEDURAL=
LLM_PROVIDER_CONSOLIDATION=
```

Behavior:

- **Normalization**: trim + lowercase. Procedural and consolidation accept the same tokens as global `LLM_PROVIDER` (`openai`, `gemini`, `ollama`, `auto`). Relation extraction also accepts `typesafe`.
- **typesafe**: scores relations with the TypeSafe provider's `jev` model (System One noul) using `TYPESAFE_API_KEY` and does not fall back to a chat provider. `LLM_MODEL_RELATION_EXTRACTION` is not read; the model is `TYPESAFE_MODEL`. `typesafe` on the procedural or consolidation key still warns once and is ignored.
- **jev (alias)**: the old value `jev` is still accepted and means `typesafe`. The settings screen shows it as `typesafe`.
- **Invalid values**: treated as unset for that job, with a one-time `[CONFIG WARN]` at config load/init. The process does not abort.
- **Prefer-then-fallback**: a chat override is the job's preferred provider. Unavailability uses the existing fallback policy. `typesafe` does not enter that fallback.
- **Override equals global**: valid no-op (still used for model binding and Ollama readiness).
- **Ollama readiness**: if any of the three overrides is `ollama`, initialization runs the Ollama connection check even when the global default is cloud.

### Model-override binding (no cross-provider model leak)

Each `LLM_MODEL_*` is bound to:

1. The job's valid `LLM_PROVIDER_*` if set, otherwise
2. The global default provider resolved for that invocation

If the runtime provider diverges from that bound provider (e.g. after fallback), the mismatched model name is **not** applied; the runtime provider's default model is used instead. That discard is logged and does not by itself fail the job.

## Text sent to the judges

When one of these features runs, it sends memory text to that feature's provider, including memories in the `private` scope. Relation extraction runs on every save when a provider is available. The others are off by default.

| Setting | Text sent |
|---|---|
| `SEARCH_REJECTION_GATE=typesafe` | the search query and part of each top candidate |
| `CONSOLIDATION_JUDGE=typesafe` | part of the two memories being compared |
| relation extraction through `LLM_PROVIDER_RELATION_EXTRACTION` or the global `LLM_PROVIDER` | the new memory and the candidate memories |
| `SUPERSEDE_CANDIDATE_SCAN_ENABLED=true` | the two memories being compared |
| `PROCEDURAL_EXTRACTION_STRATEGY=llm_first` | the failure record and reflection notes |

Right before sending, parts that look like secrets or personal data are replaced with `[REDACTED:<RULE>]`. Different values in one request are told apart by number, as in `[REDACTED:EMAIL#1]`. Procedural extraction does not number them. Stored memories do not change. The rules are the ones listed under "저장 전 마스킹" in the [`@memento/agent-integration` README](../../../packages/memento-agent-integration/README.md), plus a set used only for outgoing text (`outbound-patterns.ts`). Only known shapes are masked, so if some text must never leave the machine, turn the feature off or use only a local provider (Ollama). If Ollama cannot be reached, a feature may fall back to another provider that has a key, so remove those keys as well. `typesafe` has no local option.

## Fallback Behavior

Memento applies automatic fallback when a provider cannot be initialized:

- `LLM_PROVIDER=openai` with a failing OpenAI initialization: falls back to Gemini if `GEMINI_API_KEY` is available.
- `LLM_PROVIDER=gemini` with a failing Gemini initialization: falls back to OpenAI if `OPENAI_API_KEY` is available.
- `LLM_PROVIDER=ollama` with a failed Ollama connection: tries OpenAI first, then Gemini.

If all providers fail, LLM-dependent features (relation extraction, consolidation, etc.) are disabled and a warning is logged. Core `remember` and `recall` operations continue to function.

## Complete Configuration Examples

### Fully local (no cost)

```bash
EMBEDDING_PROVIDER=minilm
LLM_PROVIDER=ollama
OLLAMA_BASE_URL=http://localhost:11434
OLLAMA_MODEL=llama3
```

### Mixed (local embeddings, cloud LLM)

```bash
EMBEDDING_PROVIDER=minilm
LLM_PROVIDER=openai
OPENAI_API_KEY=sk-...
OPENAI_LLM_MODEL=gpt-4o-mini
```

### Fully cloud with per-use-case tuning

```bash
EMBEDDING_PROVIDER=openai
OPENAI_API_KEY=sk-...
OPENAI_MODEL=text-embedding-3-small
LLM_PROVIDER=openai
OPENAI_LLM_MODEL=gpt-4o-mini
# Use a more capable model only for consolidation
LLM_MODEL_CONSOLIDATION=gpt-4o
```

## Troubleshooting

**All providers unavailable.** Check that API keys are set correctly and that the Ollama server is running. Start Ollama with `ollama serve` and verify `http://localhost:11434/api/tags` is reachable in a browser.

**Ollama connection failure.** Confirm `OLLAMA_BASE_URL` is correct. If running inside a Docker container, you may need to use `http://host.docker.internal:11434` instead of `localhost`.

**Unexpected provider selection.** Runtime environment variables override `.env` file values. Check whether `LLM_PROVIDER` has been exported in your shell session before looking at the `.env` file.

## Related Documentation

- [Embedding Configuration](./embedding-configuration.md)
- [Embedding Service Overview](./embedding-service-guide.md)
