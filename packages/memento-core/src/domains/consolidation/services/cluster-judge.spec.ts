import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClusterJudgeScoreRepository } from '../repositories/consolidation-cache-repository.js';
import { applyConsolidationTestSchema } from '../__tests__/consolidation-test-schema.js';
import {
  createClusterJudge,
  type ClusterJudgeScoreStore,
  JevClusterJudge
} from './cluster-judge.js';
import { logger } from '../../../shared/utils/logger.js';
import { getClusterJudgeThreshold } from '../../../shared/config/cluster-judge-config.js';

const originalFetch = globalThis.fetch;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('JevClusterJudge', () => {
  /** Pair i is sent as a${i}/b${i}; answers q0 after a delay that grows as i shrinks, so later pairs finish first. */
  function delayedFetch(scoreOf: (pairIndex: number) => number | null, stats: { inFlight: number; max: number }) {
    return vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      const { state } = JSON.parse(String(init?.body)) as { state: { a0: string } };
      const i = Number(state.a0.slice(1));
      stats.inFlight++;
      stats.max = Math.max(stats.max, stats.inFlight);
      await new Promise(resolve => setTimeout(resolve, 30 - i));
      stats.inFlight--;
      const score = scoreOf(i);
      return score === null ? jsonResponse(500, {}) : jsonResponse(200, { answers: { q0: { noul: score } } });
    });
  }

  it('sends one request per pair, at most 10 at once, and keeps the pair order', async () => {
    const stats = { inFlight: 0, max: 0 };
    const fetchMock = delayedFetch(i => i / 100, stats);
    vi.stubGlobal('fetch', fetchMock);

    const judge = new JevClusterJudge({ apiKey: 'key' });
    const pairs = Array.from({ length: 23 }, (_, i) => ({ a: `a${i}`, b: `b${i}` }));
    const scores = (await judge.scorePairs(pairs)).map(s => s.score);

    const asked = fetchMock.mock.calls.map(([, init]) =>
      Object.keys((JSON.parse(String((init as RequestInit).body)) as { questions: object }).questions)
    );
    expect(asked).toEqual(pairs.map(() => ['q0']));
    expect(stats.max).toBe(10);
    expect(scores).toEqual(pairs.map((_, i) => i / 100));
  });

  it('a failed request leaves the other pairs scored, is not retried and is not cached', async () => {
    const stats = { inFlight: 0, max: 0 };
    let failing = true;
    const fetchMock = delayedFetch(i => (failing && i === 9 ? null : 0.8), stats);
    vi.stubGlobal('fetch', fetchMock);

    const judge = new JevClusterJudge({ apiKey: 'key' });
    const pairs = Array.from({ length: 13 }, (_, i) => ({ a: `a${i}`, b: `b${i}` }));
    const first = (await judge.scorePairs(pairs)).map(s => s.score);

    expect(fetchMock).toHaveBeenCalledTimes(13);
    expect(first.map(s => Number.isNaN(s))).toEqual(pairs.map((_, i) => i === 9));
    expect(first.filter(s => s === 0.8)).toHaveLength(12);

    failing = false;
    const second = await judge.scorePairs(pairs);
    expect(fetchMock).toHaveBeenCalledTimes(14);
    expect(second[9]).toEqual({ score: 0.8, cacheHit: false });
  });

  it('stops sending after a 429, scores the unsent pairs NaN and asks for them next time', async () => {
    let limited = true;
    let release!: () => void;
    const othersHeld = new Promise<void>(resolve => {
      release = resolve;
    });
    const fetchMock = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      const { state } = JSON.parse(String(init?.body)) as { state: { a0: string } };
      if (limited && state.a0 === 'a0') {
        setTimeout(release, 10);
        return jsonResponse(429, {});
      }
      if (limited) {
        await othersHeld;
      }
      return jsonResponse(200, { answers: { q0: { noul: 0.7 } } });
    });
    vi.stubGlobal('fetch', fetchMock);

    const warn = vi.spyOn(logger, 'warn');
    const judge = new JevClusterJudge({ apiKey: 'key' });
    const pairs = Array.from({ length: 25 }, (_, i) => ({ a: `a${i}`, b: 'b' }));
    const first = await judge.scorePairs(pairs);

    expect(fetchMock).toHaveBeenCalledTimes(10);
    expect(warn.mock.calls.map(([message]) => message)).toContain(
      'Consolidation judge: stopped after a 429 (15 requests not sent)'
    );
    expect(first.map(s => Number.isNaN(s.score))).toEqual(pairs.map((_, i) => i === 0 || i >= 10));

    warn.mockClear();
    limited = false;
    const second = await judge.scorePairs(pairs);
    expect(fetchMock).toHaveBeenCalledTimes(10 + 16);
    expect(second.every(s => s.score === 0.7)).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it('times out each request on its own', async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.fn().mockImplementation(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((resolve, reject) => {
            const { state } = JSON.parse(String(init?.body)) as { state: { a0: string } };
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
            if (state.a0 !== 'a0') {
              setTimeout(() => resolve(jsonResponse(200, { answers: { q0: { noul: 0.7 } } })), 60);
            }
          })
      );
      vi.stubGlobal('fetch', fetchMock);

      const judge = new JevClusterJudge({ apiKey: 'key', timeoutMs: 100 });
      const pending = judge.scorePairs(Array.from({ length: 12 }, (_, i) => ({ a: `a${i}`, b: 'b' })));
      await vi.advanceTimersByTimeAsync(130);
      const scores = await pending;

      expect(scores[0]!.score).toBeNaN();
      expect(scores.slice(1).every(s => s.score === 0.7)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends the expected request body shape', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse(200, { answers: { q0: { noul: 0.5 } } })
    );
    vi.stubGlobal('fetch', fetchMock);

    const longTail = 'x'.repeat(500);
    const judge = new JevClusterJudge({ apiKey: 'test-key' });
    await judge.scorePairs([{ a: `결정: alpha\n${longTail}`, b: 'beta body' }]);

    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    const body = JSON.parse(String(init.body)) as {
      model: string;
      state: Record<string, string>;
      questions: Record<string, { type: string; instructions: string }>;
    };
    expect(body.model).toBe('jev-latest');
    expect(body.state.a0).toBe(`alpha\n${'x'.repeat(394)}`);
    expect(body.state.a0.length).toBe(400);
    expect(body.questions.q0).toEqual({
      type: 'noul',
      instructions:
        '기억 A 와 기억 B 는 같은 작업이나 같은 주제를 다룬다 (기억 A = a0, 기억 B = b0)'
    });
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer test-key');
  });

  it('returns NaN when fetch rejects', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network down')));

    const judge = new JevClusterJudge({ apiKey: 'key' });
    const scores = (await judge.scorePairs([{ a: 'a', b: 'b' }])).map(s => s.score);
    expect(scores).toEqual([Number.NaN]);
  });

  it('returns NaN when the response has no answer', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => jsonResponse(200, { answers: {} })));

    const judge = new JevClusterJudge({ apiKey: 'key' });
    const scores = await judge.scorePairs([{ a: 'a0', b: 'b0' }]);
    expect(scores[0]!.score).toBeNaN();
  });
});

describe('#1668: JevClusterJudge score cache', () => {
  function answeringFetch(score = 0.8) {
    return vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { questions: Record<string, unknown> };
      const answers: Record<string, { noul: number }> = {};
      for (const key of Object.keys(body.questions)) {
        answers[key] = { noul: score };
      }
      return jsonResponse(200, { answers });
    });
  }

  function sentStates(fetchMock: ReturnType<typeof vi.fn>, call: number): string[] {
    const init = fetchMock.mock.calls[call]![1] as RequestInit;
    return Object.values((JSON.parse(String(init.body)) as { state: Record<string, string> }).state);
  }

  const pairs = [
    { a: 'seed', b: 'member one' },
    { a: 'seed', b: 'member two' }
  ];

  it('serves a repeated pair from cache without calling Jev', async () => {
    const fetchMock = answeringFetch();
    vi.stubGlobal('fetch', fetchMock);
    const judge = new JevClusterJudge({ apiKey: 'key' });

    const first = await judge.scorePairs(pairs);
    const second = await judge.scorePairs(pairs);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(first).toEqual([
      { score: 0.8, cacheHit: false },
      { score: 0.8, cacheHit: false }
    ]);
    expect(second).toEqual([
      { score: 0.8, cacheHit: true },
      { score: 0.8, cacheHit: true }
    ]);
  });

  it('re-judges only the pair whose content changed', async () => {
    const fetchMock = answeringFetch();
    vi.stubGlobal('fetch', fetchMock);
    const judge = new JevClusterJudge({ apiKey: 'key' });

    await judge.scorePairs(pairs);
    const second = await judge.scorePairs([pairs[0]!, { a: 'seed', b: 'member two edited' }]);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(sentStates(fetchMock, 2)).toEqual(['seed', 'member two edited']);
    expect(second.map(s => s.cacheHit)).toEqual([true, false]);
  });

  it('re-judges when the judge model changes', async () => {
    const fetchMock = answeringFetch();
    vi.stubGlobal('fetch', fetchMock);
    const scoreCache = new Map<string, number>();

    await new JevClusterJudge({ apiKey: 'key', model: 'jev-a', scoreCache }).scorePairs(pairs);
    const second = await new JevClusterJudge({ apiKey: 'key', model: 'jev-b', scoreCache }).scorePairs(pairs);

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(second.every(s => !s.cacheHit)).toBe(true);
  });

  it('does not cache a failed or missing score', async () => {
    let answered = false;
    const fetchMock = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      const { state } = JSON.parse(String(init?.body)) as { state: { b0: string } };
      if (answered) {
        return jsonResponse(200, { answers: { q0: { noul: 0.8 } } });
      }
      return state.b0 === 'member one' ? jsonResponse(500, {}) : jsonResponse(200, { answers: {} });
    });
    vi.stubGlobal('fetch', fetchMock);
    const judge = new JevClusterJudge({ apiKey: 'key' });

    const first = await judge.scorePairs(pairs);
    expect(first.every(s => Number.isNaN(s.score) && !s.cacheHit)).toBe(true);

    answered = true;
    const second = await judge.scorePairs(pairs);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(second).toEqual([
      { score: 0.8, cacheHit: false },
      { score: 0.8, cacheHit: false }
    ]);
  });

  it('evicts the least recently used pair past the size limit', async () => {
    const fetchMock = answeringFetch();
    vi.stubGlobal('fetch', fetchMock);
    const judge = new JevClusterJudge({ apiKey: 'key', scoreCacheMaxEntries: 2 });
    const p = (b: string) => ({ a: 'seed', b });

    await judge.scorePairs([p('x'), p('y')]);
    await judge.scorePairs([p('x')]);
    await judge.scorePairs([p('z')]);
    const result = await judge.scorePairs([p('x'), p('y'), p('z')]);

    expect(result.map(s => s.cacheHit)).toEqual([true, false, true]);
    expect(sentStates(fetchMock, fetchMock.mock.calls.length - 1)).toEqual(['seed', 'y']);
  });
});

describe('#1972: JevClusterJudge score store', () => {
  const pairs = [
    { a: 'seed', b: 'member one' },
    { a: 'seed', b: 'member two' }
  ];

  function answeringFetch(score = 0.8) {
    return vi.fn().mockImplementation(async () => jsonResponse(200, { answers: { q0: { noul: score } } }));
  }

  function setup() {
    const db = new Database(':memory:');
    applyConsolidationTestSchema(db);
    return { db, store: new ClusterJudgeScoreRepository(db) };
  }

  it('a judge created after a restart reuses the stored scores without calling Jev', async () => {
    const { db, store } = setup();
    const fetchMock = answeringFetch(0.7);
    vi.stubGlobal('fetch', fetchMock);

    await new JevClusterJudge({ apiKey: 'key', scoreStore: store }).scorePairs(pairs);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const afterRestart = await new JevClusterJudge({ apiKey: 'key', scoreStore: store }).scorePairs(pairs);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(afterRestart).toEqual([
      { score: 0.7, cacheHit: true },
      { score: 0.7, cacheHit: true }
    ]);
    db.close();
  });

  it('keeps scores whose save failed and writes them with the next save', async () => {
    const { db, store } = setup();
    vi.stubGlobal('fetch', answeringFetch(0.6));
    let failures = 1;
    const flaky = Object.assign(Object.create(store), {
      save: (scope: string, entries: Array<[string, number]>) => {
        if (failures-- > 0) throw new Error('database is locked');
        store.save(scope, entries);
      }
    }) as ClusterJudgeScoreStore;
    const judge = new JevClusterJudge({ apiKey: 'key', scoreStore: flaky });

    await judge.scorePairs([pairs[0]!]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM cluster_judge_score').get()).toEqual({ n: 0 });
    await judge.scorePairs([pairs[1]!]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM cluster_judge_score').get()).toEqual({ n: 2 });
    db.close();
  });

  it('does not delete a row from the store when the same call wrote its key to memory again', async () => {
    const { db, store } = setup();
    vi.stubGlobal('fetch', answeringFetch(0.6));
    const judge = new JevClusterJudge({ apiKey: 'key', scoreStore: store, scoreCacheMaxEntries: 1 });
    // 용량 1 에서 [K, A, K]: A 가 K 를 밀어냈다가 K 가 다시 들어온다. 메모리에 남은 K 의 행은 저장소에도 있어야 한다
    await judge.scorePairs([pairs[0]!, pairs[1]!, { ...pairs[0]! }]);
    const rows = db.prepare('SELECT COUNT(*) AS n FROM cluster_judge_score').get() as { n: number };
    expect(rows.n).toBe(1);
    db.close();
  });

  it('judges again after the model changes and drops the old model rows', async () => {
    const { db, store } = setup();
    const fetchMock = answeringFetch();
    vi.stubGlobal('fetch', fetchMock);

    await new JevClusterJudge({ apiKey: 'key', model: 'jev-a', scoreStore: store }).scorePairs(pairs);
    const second = await new JevClusterJudge({ apiKey: 'key', model: 'jev-b', scoreStore: store }).scorePairs(pairs);

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(second.every(s => !s.cacheHit)).toBe(true);
    // 질문 글과 배치 크기가 scope 에 들어 있어, 바꾸면 옛 점수가 저절로 버려진다
    const { questions } = JSON.parse(String(fetchMock.mock.calls.at(-1)![1].body));
    const asked = createHash('sha256').update(questions.q0.instructions).digest('hex').slice(0, 12);
    expect(db.prepare('SELECT DISTINCT scope FROM cluster_judge_score').all()).toEqual([{ scope: `jev-b:1:1:${asked}` }]);
    db.close();
  });

  it('keys on the text that is sent, so a change past the cut reuses the score and one inside it does not', async () => {
    const { db, store } = setup();
    const fetchMock = answeringFetch();
    vi.stubGlobal('fetch', fetchMock);
    const judge = (): JevClusterJudge => new JevClusterJudge({ apiKey: 'key', scoreStore: store });
    const head = 'x'.repeat(399);

    await judge().scorePairs([{ a: `${head}y old tail`, b: 'b' }]);
    const after = judge();
    await after.scorePairs([{ a: `${head}y new tail`, b: 'b' }]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await after.scorePairs([{ a: `${head}z old tail`, b: 'b' }]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    db.close();
  });

  it('does not store a failed score', async () => {
    const { db, store } = setup();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(500, {})));

    await new JevClusterJudge({ apiKey: 'key', scoreStore: store }).scorePairs(pairs);

    expect(db.prepare('SELECT COUNT(*) AS n FROM cluster_judge_score').get()).toEqual({ n: 0 });
    db.close();
  });

  it('keeps the most recently used rows within the size limit across restarts', async () => {
    const { db, store } = setup();
    const fetchMock = answeringFetch();
    vi.stubGlobal('fetch', fetchMock);
    const p = (b: string) => ({ a: 'seed', b });

    const first = new JevClusterJudge({ apiKey: 'key', scoreStore: store, scoreCacheMaxEntries: 2 });
    await first.scorePairs([p('x'), p('y')]);
    await first.scorePairs([p('z')]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM cluster_judge_score').get()).toEqual({ n: 2 });

    const restarted = new JevClusterJudge({ apiKey: 'key', scoreStore: store, scoreCacheMaxEntries: 2 });
    const result = await restarted.scorePairs([p('x'), p('y'), p('z')]);
    expect(result.map(s => s.cacheHit)).toEqual([false, true, true]);
    db.close();
  });

  it('a hit on a row used within a day does not write it again', async () => {
    const { db, store } = setup();
    vi.stubGlobal('fetch', answeringFetch());
    const judge = new JevClusterJudge({ apiKey: 'key', scoreStore: store });
    await judge.scorePairs(pairs);
    const before = db.prepare('SELECT cache_key, last_used_at FROM cluster_judge_score ORDER BY cache_key').all();
    db.prepare(`UPDATE cluster_judge_score SET last_used_at = '2020-01-01T00:00:00.000Z' WHERE cache_key = (SELECT MIN(cache_key) FROM cluster_judge_score)`).run();

    await judge.scorePairs(pairs);

    const after = db.prepare('SELECT cache_key, last_used_at FROM cluster_judge_score ORDER BY cache_key').all() as Array<{ last_used_at: string }>;
    expect(after[0]!.last_used_at).not.toBe('2020-01-01T00:00:00.000Z');
    expect(after[1]).toEqual(before[1]);
    db.close();
  });

  it('saves scores while a long run is still judging, so a restart in the middle keeps them', async () => {
    const saves: number[] = [];
    const store: ClusterJudgeScoreStore = {
      load: () => [],
      prune: () => undefined,
      save: (_scope, entries) => {
        saves.push(entries.length);
      },
      touch: () => undefined,
      remove: () => undefined
    };
    vi.stubGlobal('fetch', answeringFetch());
    const many = Array.from({ length: 250 }, (_, i) => ({ a: 'seed', b: `member ${i}` }));

    await new JevClusterJudge({ apiKey: 'key', scoreStore: store }).scorePairs(many);

    expect(saves).toEqual([100, 100, 50]);
  });

  it('a failing save does not skip touching used rows or removing evicted ones', async () => {
    const calls: string[] = [];
    const store: ClusterJudgeScoreStore = {
      load: () => [],
      prune: () => undefined,
      save: () => {
        calls.push('save');
        throw new Error('busy');
      },
      touch: () => {
        calls.push('touch');
      },
      remove: () => {
        calls.push('remove');
      }
    };
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    vi.stubGlobal('fetch', answeringFetch());
    const judge = new JevClusterJudge({ apiKey: 'key', scoreStore: store, scoreCacheMaxEntries: 2 });
    const p = (b: string) => ({ a: 'seed', b });

    await judge.scorePairs([p('x'), p('y')]);
    calls.length = 0;
    await judge.scorePairs([p('x'), p('z')]);

    expect(calls).toEqual(['save', 'touch', 'remove']);
  });

  it('still scores when the store cannot be read or written', async () => {
    const broken: ClusterJudgeScoreStore = {
      load: () => {
        throw new Error('disk');
      },
      prune: () => {
        throw new Error('disk');
      },
      save: () => {
        throw new Error('disk');
      },
      touch: () => {
        throw new Error('disk');
      },
      remove: () => {
        throw new Error('disk');
      }
    };
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    vi.stubGlobal('fetch', answeringFetch(0.9));
    const judge = new JevClusterJudge({ apiKey: 'key', scoreStore: broken });

    expect((await judge.scorePairs(pairs)).map(s => s.score)).toEqual([0.9, 0.9]);
    expect((await judge.scorePairs(pairs)).every(s => s.cacheHit)).toBe(true);
    expect(warn).toHaveBeenCalled();
  });
});

describe('getClusterJudgeThreshold', () => {
  it('defaults to 0.6', () => {
    delete process.env.CONSOLIDATION_JUDGE_THRESHOLD;
    expect(getClusterJudgeThreshold()).toBe(0.6);
  });

  it('parses valid overrides', () => {
    vi.stubEnv('CONSOLIDATION_JUDGE_THRESHOLD', '0.7');
    expect(getClusterJudgeThreshold()).toBe(0.7);
  });

  it('falls back to 0.6 for invalid values', () => {
    for (const bad of ['abc', '0', '1.5']) {
      vi.stubEnv('CONSOLIDATION_JUDGE_THRESHOLD', bad);
      expect(getClusterJudgeThreshold()).toBe(0.6);
    }
  });
});

describe('createClusterJudge', () => {
  it('returns null when env is unset', () => {
    delete process.env.CONSOLIDATION_JUDGE;
    expect(createClusterJudge('key', undefined)).toBeNull();
  });

  it('returns null for typesafe with empty key', () => {
    vi.stubEnv('CONSOLIDATION_JUDGE', 'typesafe');
    expect(createClusterJudge('', undefined)).toBeNull();
  });

  it('returns JevClusterJudge for typesafe with key', () => {
    vi.stubEnv('CONSOLIDATION_JUDGE', 'typesafe');
    const judge = createClusterJudge('secret', 'custom-model');
    expect(judge).toBeInstanceOf(JevClusterJudge);
  });
});

describe('JevClusterJudge 가 보내는 글', () => {
  const VALUE = 'Kx7mQ2vLp9RtW4';
  const stubScores = () => {
    const sent: Array<{ a0: string; b0: string }> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const { state } = JSON.parse(String(init?.body)) as { state: { a0: string; b0: string } };
      sent.push(state);
      return jsonResponse(200, { answers: { q0: { noul: state.a0.startsWith('첫') ? 0.2 : 0.9 } } });
    }));
    return sent;
  };

  it('비밀 값을 표식으로 바꾸고 점수는 물어본 짝의 순서로 돌려준다', async () => {
    const sent = stubScores();
    const judge = new JevClusterJudge({ apiKey: 'key' });
    const scores = await judge.scorePairs([
      { a: `첫 글 DB_PASSWORD=${VALUE}`, b: '보통 글' },
      { a: '보통 글', b: `첫 글 DB_PASSWORD=${VALUE}` },
    ]);
    expect(sent).toEqual([
      { a0: '첫 글 DB_PASSWORD=[REDACTED:PASSWORD]', b0: '보통 글' },
      { a0: '보통 글', b0: '첫 글 DB_PASSWORD=[REDACTED:PASSWORD]' },
    ]);
    expect(scores.map(s => s.score)).toEqual([0.2, 0.9]);
  });

  it('값만 다른 짝은 표식의 번호가 다르고, 값이 같으면 번호를 붙이지 않는다', async () => {
    const sent = stubScores();
    await new JevClusterJudge({ apiKey: 'key' }).scorePairs([
      { a: '담당 kim@example.com', b: '담당 lee@example.com' },
      { a: '담당 kim@example.com', b: '문의 kim@example.com' },
    ]);
    expect(sent).toEqual([
      { a0: '담당 [REDACTED:EMAIL#1]', b0: '담당 [REDACTED:EMAIL#2]' },
      { a0: '담당 [REDACTED:EMAIL]', b0: '문의 [REDACTED:EMAIL]' },
    ]);
  });

  it.each([
    [' DB_PASSWORD=', VALUE], [' 담당 ', 'kimlee@example.com'], [' 문의 ', '010-2468-1357'], [' postgres://kim:', `${VALUE}@db/x`],
  ])('400자에서 자르는 자리에 %s 뒤의 값이 걸려도 값의 앞부분이 남지 않는다', async (head, value) => {
    const sent = stubScores();
    await new JevClusterJudge({ apiKey: 'key' }).scorePairs([
      { a: `${'가'.repeat(400 - head.length - 6)}${head}${value} 뒤`, b: '보통 글' },
    ]);
    expect(sent[0]!.a0).toBe(`${'가'.repeat(400 - head.length - 6)}${head}[REDAC`);
  });

  it('비밀 값이 없는 글은 라벨만 떼고 그대로 보내며, 저장된 점수의 열쇠가 그대로다', async () => {
    const sent = stubScores();
    const scoreCache = new Map<string, number>();
    await new JevClusterJudge({ apiKey: 'k', scoreCache }).scorePairs([
      { a: '결정: 캐시를 켠다', b: '- 근거: 재시작 뒤 점수를 다시 쓴다' },
    ]);
    expect(sent[0]!.a0).toBe('캐시를 켠다');
    expect([...scoreCache.keys()]).toEqual([
      'jev-latest:1:1:3249dc665b55:89b2a1b710aacc87ad40b8398eab009aaad61f9eb1c7e3d47030f3bf02279bfa:acdda8bbf5785fba24769d241804b140da46556262d2fb0168c7d87b0012bf0a',
    ]);
  });

  it('자모로 나뉜 글은 맞춘 뒤에 가리고, 보내는 글에만 쓰는 모양도 표식으로 바꾼다', async () => {
    const sent = stubScores();
    await new JevClusterJudge({ apiKey: 'key' }).scorePairs([
      { a: `비밀번호는 ${VALUE} 이다`.normalize('NFD'), b: '녹음 Call_01024681357_2026.m4a' },
    ]);
    expect(sent).toEqual([{ a0: '비밀번호는 [REDACTED:PASSWORD] 이다', b0: '녹음 Call_[REDACTED:PHONE]_2026.m4a' }]);
  });

  it('여러 짝에 드는 긴 글도 한 번만 읽는다', async () => {
    const sent = stubScores();
    const texts = Array.from({ length: 40 }, (_, i) => `${i}번 담당 user${i}@example.com ${'보통 글이 이어진다. '.repeat(4_000)}`);
    const pairs = texts.flatMap((a, i) => texts.slice(i + 1).map(b => ({ a, b })));
    const started = performance.now();
    await new JevClusterJudge({ apiKey: 'key' }).scorePairs(pairs);
    expect(sent).toHaveLength(780);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
