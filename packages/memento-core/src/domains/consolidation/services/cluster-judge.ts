/**
 * #1225: second opinion on consolidation clusters. Local embedding cosine similarity groups records of
 * the same genre (e.g. two unrelated work logs) above the cluster threshold; a judge model
 * decides whether two texts cover the same task or topic.
 *
 * This fetch stays private. SystemOneClient retries a WAF block with fences removed, and
 * that retry would change consolidation scores.
 */
import { redactText, redactTogether } from '@memento/agent-integration';
import type { OutboundText } from '../../../shared/utils/attachment-egress.js';
import { logger } from '../../../shared/utils/logger.js';
import { isClusterJudgeEnabled } from '../../../shared/config/cluster-judge-config.js';
import { stripMemoryTemplateLabels } from '../../../shared/utils/template-label-normalizer.js';
import { classifyLlmAttemptOutcome } from '../../../shared/services/llm-usage/llm-usage-classify.js';
import { parseSystemOneUsage } from '../../../shared/services/typesafe/system-one-client.js';
import { recordLlmUsageAttempt } from '../../../shared/services/llm-usage/llm-usage-recorder.js';
import { runWithLlmUsageLogicalContext } from '../../../shared/services/llm-usage/llm-usage-logical-context.js';
import { hashMemoryContent } from '../../../shared/utils/memory-content-hash.js';

export interface ClusterJudgePair {
  a: OutboundText;
  b: OutboundText;
}

/** 가리고 자른, 요청에 그대로 싣는 글의 짝 */
interface SentPair {
  a: string;
  b: string;
}

export interface ClusterJudgeScore {
  score: number;
  cacheHit: boolean;
}

/**
 * #1972: keeps judge scores across restarts. Every method may throw; the judge swallows it and judges again.
 * The key is the judge's cache key; `scope` is its model and the shape of the question it asks.
 */
export interface ClusterJudgeScoreStore {
  /** Scores of this scope, least recently used first, at most `limit`. Reads only. */
  load(scope: string, limit: number): Array<[string, number]>;
  /** Deletes rows of other scopes and rows past `limit` (least recently used first). */
  prune(scope: string, limit: number): void;
  save(scope: string, entries: Array<[string, number]>): void;
  /** Marks keys as used. A row used within a day is not written again. */
  touch(keys: string[]): void;
  remove(keys: string[]): void;
}

/** Called with each finite score as its request returns, with the pair's index in the judged list. */
type ScoreSink = (pairIndex: number, score: number) => void;

export interface IClusterJudge {
  /** One P(same task or topic) per pair, in order. Never throws; NaN where no score was obtained. */
  scorePairs(pairs: ClusterJudgePair[]): Promise<ClusterJudgeScore[]>;
}

const QUESTION = '기억 A 와 기억 B 는 같은 작업이나 같은 주제를 다룬다';
/**
 * #1831: a pair's score depends on the pairs sharing its request (mean shift 0.09 on 152 pairs, 0.015 when
 * alone), and the cache keeps whichever score came first.
 */
const BATCH_SIZE = 1;
/** #1831: 152 requests, 10 at once, returned no 429. Longer bursts were not measured. */
const MAX_CONCURRENT_REQUESTS = 10;
const TEXT_CHARS = 400;
/** Bump for a request change that PROMPT_KEY and the sent texts do not show (question type, response field). */
const PROMPT_VERSION = 1;
const instructionsFor = (k: number): string => `${QUESTION} (기억 A = a${k}, 기억 B = b${k})`;

/** 짝마다 보낼 글을 만든다. 한 기억이 여러 짝에 나오므로 가릴 값이 있는 기억이 든 짝만 함께 가린다. */
function toSentPairs(pairs: ClusterJudgePair[]): SentPair[] {
  const cleaned = new Map([...new Set(pairs.flatMap(pair => [pair.a, pair.b]))].map(text => {
    const stripped = stripMemoryTemplateLabels(text);
    return [text, { stripped, plain: redactText(stripped) === stripped }] as const;
  }));
  return pairs.map(pair => {
    const a = cleaned.get(pair.a)!;
    const b = cleaned.get(pair.b)!;
    const [sentA = '', sentB = ''] = a.plain && b.plain
      ? [a.stripped, b.stripped]
      : redactTogether([a.stripped, b.stripped]).texts;
    return { a: sentA.slice(0, TEXT_CHARS), b: sentB.slice(0, TEXT_CHARS) };
  });
}

/**
 * #1972: scores outlive deploys, so a changed question or batch size must change the keys by itself.
 * Changed label stripping or TEXT_CHARS shows in the hashes of the sent texts.
 */
const PROMPT_KEY = `${PROMPT_VERSION}:${BATCH_SIZE}:${hashMemoryContent(instructionsFor(0)).slice(0, 12)}`;
/**
 * #1668: production saw 2,012 distinct pairs in 36h (~1,340/day). 10,000 covers about a week,
 * the time between deploys, in about 3 MB of heap and the same rows in cluster_judge_score (#1972).
 */
const SCORE_CACHE_MAX_ENTRIES = 10_000;
/** #1972: scores are saved this many at a time while a long run is still judging. */
const STORE_FLUSH_EVERY = 100;

interface JevClusterJudgeOptions {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  timeoutMs?: number;
  scoreCache?: Map<string, number>;
  scoreCacheMaxEntries?: number;
  /** #1972: without it the cache lives in process memory and the first run after a restart judges every pair again. */
  scoreStore?: ClusterJudgeScoreStore;
}

export class JevClusterJudge implements IClusterJudge {
  private readonly apiKey: string;
  private readonly model: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly scoreCache: Map<string, number>;
  private readonly scoreCacheMaxEntries: number;
  private readonly scoreStore: ClusterJudgeScoreStore | null;
  private storeLoaded = false;
  /** 아직 저장소에 못 쓴 점수. 쓰기가 실패하면 남아 다음 저장 때 함께 쓴다 */
  private readonly unsavedScores: Array<[string, number]> = [];

  constructor(options: JevClusterJudgeOptions) {
    this.apiKey = options.apiKey;
    this.model = options.model ?? 'jev-latest';
    this.baseUrl = options.baseUrl ?? 'https://api.typesafe.ai/v1/systemone';
    this.timeoutMs = options.timeoutMs ?? 10000;
    this.scoreCache = options.scoreCache ?? new Map();
    this.scoreCacheMaxEntries = options.scoreCacheMaxEntries ?? SCORE_CACHE_MAX_ENTRIES;
    this.scoreStore = options.scoreStore ?? null;
  }

  /**
   * #1668: rejected members stay unconsolidated and come back every hourly run with the same
   * content, so a pair is judged once per (sent texts, model, question) and its score reused.
   * The threshold is applied by the caller, so changing it needs no invalidation.
   */
  async scorePairs(pairs: ClusterJudgePair[]): Promise<ClusterJudgeScore[]> {
    this.loadStoredScores();
    const sentPairs = toSentPairs(pairs);
    const keys = sentPairs.map(pair => this.cacheKey(pair));
    const cached = keys.map(key => this.readCachedScore(key));
    const missKeys = keys.filter((_, i) => cached[i] === undefined);
    const misses = sentPairs.filter((_, i) => cached[i] === undefined);
    // A restart in the middle of a long run must not lose what was judged, so scores are saved as they arrive.
    const unsaved = this.unsavedScores;
    const saveUnsaved = (): void => {
      if (unsaved.length > 0) {
        // 쓰기가 실패하면 비우지 않아 다음 저장 때 함께 다시 쓴다
        const batch = unsaved.slice();
        if (this.guardStore('save', store => store.save(this.scope, batch))) {
          unsaved.splice(0, batch.length);
        }
      }
    };
    const fresh =
      misses.length > 0
        ? await this.judgePairs(misses, (missIndex, score) => {
            unsaved.push([missKeys[missIndex]!, score]);
            if (unsaved.length >= STORE_FLUSH_EVERY) {
              saveUnsaved();
            }
          })
        : [];
    saveUnsaved();
    const evicted: string[] = [];
    let k = 0;
    const scores = cached.map((hit, i) => {
      if (hit !== undefined) {
        return { score: hit, cacheHit: true };
      }
      const score = fresh[k++]!;
      if (Number.isFinite(score)) {
        this.writeCachedScore(keys[i]!, score, evicted);
      }
      return { score, cacheHit: false };
    });
    const usedKeys = keys.filter((_, i) => cached[i] !== undefined);
    if (usedKeys.length > 0) {
      this.guardStore('touch', store => store.touch(usedKeys));
    }
    // 같은 호출에서 밀려났다가 다시 쓴 열쇠는 메모리에 있으니 저장소에서 지우지 않는다
    const gone = evicted.filter(key => !this.scoreCache.has(key));
    if (gone.length > 0) {
      this.guardStore('remove', store => store.remove(gone));
    }
    return scores;
  }

  private get scope(): string {
    return `${this.model}:${PROMPT_KEY}`;
  }

  /** #1972: first call after a restart. Rows of another model or prompt version are dropped by the store. */
  private loadStoredScores(): void {
    if (this.storeLoaded || !this.scoreStore) {
      return;
    }
    this.storeLoaded = true;
    this.guardStore('load', store => {
      for (const [key, score] of store.load(this.scope, this.scoreCacheMaxEntries)) {
        this.writeCachedScore(key, score, []);
      }
    });
    this.guardStore('prune', store => store.prune(this.scope, this.scoreCacheMaxEntries));
  }

  /** Every store call is best effort: a failure is logged and the judge keeps working from memory. */
  private guardStore(action: string, call: (store: ClusterJudgeScoreStore) => void): boolean {
    if (!this.scoreStore) {
      return false;
    }
    try {
      call(this.scoreStore);
      return true;
    } catch (error) {
      logger.warn(`Consolidation judge: score store ${action} failed (${errorMessage(error)})`);
      return false;
    }
  }

  private cacheKey(pair: SentPair): string {
    return `${this.scope}:${hashMemoryContent(pair.a)}:${hashMemoryContent(pair.b)}`;
  }

  private readCachedScore(key: string): number | undefined {
    const score = this.scoreCache.get(key);
    if (score !== undefined) {
      this.scoreCache.delete(key);
      this.scoreCache.set(key, score);
    }
    return score;
  }

  private writeCachedScore(key: string, score: number, evicted: string[]): void {
    if (!this.scoreCache.has(key) && this.scoreCache.size >= this.scoreCacheMaxEntries) {
      const oldestKey = this.scoreCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.scoreCache.delete(oldestKey);
        evicted.push(oldestKey);
      }
    }
    this.scoreCache.set(key, score);
  }

  private async judgePairs(pairs: SentPair[], onScore: ScoreSink): Promise<number[]> {
    return runWithLlmUsageLogicalContext('cluster_judge', null, async () => {
      const batches: SentPair[][] = [];
      for (let i = 0; i < pairs.length; i += BATCH_SIZE) {
        batches.push(pairs.slice(i, i + BATCH_SIZE));
      }
      const scores = batches.map(batch => batch.map(() => Number.NaN));
      let next = 0;
      const run = { rateLimited: false };
      const worker = async (): Promise<void> => {
        // #1831: the search relevance gate shares this API key and by default fails open on a 429.
        while (next < batches.length && !run.rateLimited) {
          const i = next++;
          scores[i] = await this.scoreBatch(batches[i]!, run);
          scores[i]!.forEach((score, k) => {
            if (Number.isFinite(score)) {
              onScore(i * BATCH_SIZE + k, score);
            }
          });
        }
      };
      await Promise.all(Array.from({ length: MAX_CONCURRENT_REQUESTS }, () => worker()));
      if (next < batches.length) {
        logger.warn(`Consolidation judge: stopped after a 429 (${batches.length - next} requests not sent)`);
      }
      return scores.flat();
    });
  }

  private async scoreBatch(batch: SentPair[], run: { rateLimited: boolean }): Promise<number[]> {
    const state: Record<string, string> = {};
    const questions: Record<string, { type: 'noul'; instructions: string }> = {};
    batch.forEach((pair, k) => {
      state[`a${k}`] = pair.a;
      state[`b${k}`] = pair.b;
      questions[`q${k}`] = { type: 'noul', instructions: instructionsFor(k) };
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const startedAt = Date.now();
    try {
      const res = await fetch(this.baseUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify({ model: this.model, state, questions }),
        signal: controller.signal
      });
      const latencyMs = Math.max(0, Date.now() - startedAt);
      if (!res.ok) {
        if (res.status === 429) {
          run.rateLimited = true;
        }
        recordLlmUsageAttempt({
          provider: 'typesafe',
          model: this.model,
          outcome: res.status === 429 ? 'rate_limited' : 'failure',
          failureReason: `http_${res.status}`,
          attemptCoverage: 'full',
          inputTokens: 'unknown',
          outputTokens: 'unknown',
          latencyMs,
        });
        logger.warn(`Consolidation judge: request failed (status ${res.status}, pairs ${batch.length})`);
        return batch.map(() => Number.NaN);
      }
      const data = (await res.json()) as { answers?: Record<string, { noul?: unknown }> };
      const scores = batch.map((_, k) => {
        const noul = data.answers?.[`q${k}`]?.noul;
        return typeof noul === 'number' ? noul : Number.NaN;
      });
      const usage = parseSystemOneUsage(data);
      recordLlmUsageAttempt({
        provider: 'typesafe',
        model: this.model,
        outcome: 'success',
        attemptCoverage: 'full',
        inputTokens: usage?.inputTokens ?? 'unknown',
        outputTokens: usage?.outputTokens ?? 'unknown',
        latencyMs,
      });
      return scores;
    } catch (error) {
      const latencyMs = Math.max(0, Date.now() - startedAt);
      // A JSON SyntaxError quotes the response body, which would reach the log and failure_reason.
      const message =
        error instanceof SyntaxError ? 'parse' : error instanceof Error ? error.message : String(error);
      recordLlmUsageAttempt({
        provider: 'typesafe',
        model: this.model,
        outcome: classifyLlmAttemptOutcome(message),
        failureReason: message.slice(0, 120),
        attemptCoverage: 'full',
        inputTokens: 'unknown',
        outputTokens: 'unknown',
        latencyMs,
      });
      logger.warn(`Consolidation judge: ${message} (pairs ${batch.length})`);
      return batch.map(() => Number.NaN);
    } finally {
      clearTimeout(timer);
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createClusterJudge(
  apiKey: string | undefined,
  model: string | undefined,
  scoreStore?: ClusterJudgeScoreStore
): IClusterJudge | null {
  if (!isClusterJudgeEnabled()) {
    return null;
  }
  if (!apiKey || apiKey.trim() === '') {
    logger.error('CONSOLIDATION_JUDGE=typesafe but TYPESAFE_API_KEY is empty; consolidation runs without the judge.');
    return null;
  }
  return new JevClusterJudge({ apiKey, model: model || undefined, scoreStore });
}
