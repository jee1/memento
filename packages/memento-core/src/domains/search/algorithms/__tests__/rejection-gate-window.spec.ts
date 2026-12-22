/**
 * #2003 판정기가 보는 글(긴 기억의 뒷부분)과 후보 수(limit 이 작은 호출).
 * 판정기 클라이언트는 가짜다. 유료 호출이 없다.
 */

import { describe, expect, it, vi } from 'vitest';
import { HybridSearchEngine } from '../hybrid-search-engine.js';
import type {
  IAdaptiveWeightCalculator,
  IEmbeddingService,
  ISearchLogger,
  ISearchResultCombiner,
  ITextSearchEngine,
  IVectorSearchEngine,
} from '../hybrid-search-engine.js';
import { JevRelevanceGate } from '../../services/relevance-gate/jev-relevance-gate.js';
import type { SystemOneClient } from '../../../../shared/services/typesafe/system-one-client.js';
import { PLAIN_MEMORY_DB } from '../../../../test/helpers/outbound-test-kit.js';
import { sqliteRepositoryProvider } from '../../../../infrastructure/database/factories/sqlite-repository-provider.js';

const ANSWER = '주황고래';
/** 답의 이름이 300자 뒤에서 처음 나오는 긴 기억 */
const LONG_MEMORY = `${'다른 항목의 기록이다. '.repeat(30)}${ANSWER} 배포는 화요일에 한다. ${'뒤쪽 기록. '.repeat(30)}`;
const QUERY = `${ANSWER}를 언제 배포하나`;

function fakeItem(index: number, content: string) {
  return {
    id: `m${index}`,
    content,
    type: 'episodic',
    importance: 0.5,
    created_at: '2026-12-01T00:00:00.000Z',
    pinned: false,
    textScore: 0.5,
    vectorScore: 0.5,
    finalScore: 0.5,
    recall_reason: 'test',
  };
}

/** 답이 든 긴 기억은 융합 순위 5위다 */
const RANKED = Array.from({ length: 12 }, (_, i) => fakeItem(i + 1, i === 4 ? LONG_MEMORY : `관계 없는 기억 ${i + 1}`));

/** 넘겨받은 글에 답의 이름이 있을 때만 0.9 를 주는 가짜 판정기 */
function fakeJevGate() {
  const ask = vi.fn(async (state: Record<string, string>, questions: Array<{ id: string }>) => ({
    ok: true as const,
    noulById: new Map(questions.map((q) => [q.id, state[q.id]?.includes(ANSWER) ? 0.9 : 0.01])),
    model: 'fake',
    usage: undefined,
    wafRetried: false,
  }));
  return { gate: new JevRelevanceGate({ ask } as unknown as SystemOneClient, 'fake', 300), ask };
}

function makeEngine() {
  const textSearch = vi.fn().mockResolvedValue({ items: [], total_count: 0, query_time: 0 });
  const engine = new HybridSearchEngine(
    sqliteRepositoryProvider,
    { search: textSearch } as unknown as ITextSearchEngine,
    { isAvailable: () => false, searchBySimilarity: vi.fn(), getEmbeddingStats: vi.fn() } as unknown as IEmbeddingService,
    { initialize: vi.fn(), getIndexStatus: () => ({ available: false }), search: vi.fn() } as unknown as IVectorSearchEngine,
    { combine: () => [] } as unknown as ISearchResultCombiner,
    { calculateWeights: () => ({ vectorWeight: 0.6, textWeight: 0.4 }) } as unknown as IAdaptiveWeightCalculator,
    { logSearchStart: vi.fn(), logSearchStep: vi.fn(), logSearchComplete: vi.fn(), logSearchError: vi.fn() } as unknown as ISearchLogger,
  );
  const ranker = (engine as unknown as {
    resultRanker: { combineAndSortResults: (...args: unknown[]) => Promise<unknown[]> };
  }).resultRanker;
  vi.spyOn(ranker, 'combineAndSortResults').mockImplementation(async (...args) => RANKED.slice(0, args[3] as number));
  return { engine, textSearch };
}

const db = PLAIN_MEMORY_DB;

describe('#2003 기각 게이트 창', () => {
  it.each([2, 3])('limit %i 호출도 상위 10개를 판정하고 limit 으로 자른다', async (limit) => {
    const { engine, textSearch } = makeEngine();
    const { gate, ask } = fakeJevGate();
    engine.setRejectionGate(gate);

    const out = await engine.search(db, { query: QUERY, limit });

    expect(out.rejection_gate?.verdict).toBe('passed');
    expect(out.items.map((i) => i.id)).toEqual(RANKED.slice(0, limit).map((i) => i.id));
    expect(out.total_count).toBe(limit);
    expect(out.gate_item_scores?.map((s) => s.id)).toEqual(RANKED.slice(0, 10).map((i) => i.id));
    expect(Object.keys(ask.mock.calls[0]![0]).filter((k) => k !== 'query')).toHaveLength(10);
    // limit 10 호출과 같은 후보 풀에서 뽑는다
    expect(textSearch.mock.calls[0]![1]).toMatchObject({ limit: 20 });
  });

  it('게이트가 없으면 limit 이 후보 풀을 정하는 동작이 그대로다', async () => {
    const { engine, textSearch } = makeEngine();

    const out = await engine.search(db, { query: QUERY, limit: 3 });

    expect(out.items).toHaveLength(3);
    expect(textSearch.mock.calls[0]![1]).toMatchObject({ limit: 6 });
  });
});

describe('#2003 판정기에 넘기는 글', () => {
  async function sentText(query: string, doc: string): Promise<string> {
    const { gate, ask } = fakeJevGate();
    await gate.score(query, [doc]);
    return ask.mock.calls[0]![0].c0!;
  }

  it('답이 300자 뒤에 있으면 그 둘레를 상한 안에서 넘긴다', async () => {
    expect(LONG_MEMORY.indexOf(ANSWER)).toBeGreaterThan(300);

    const text = await sentText(QUERY, LONG_MEMORY);

    expect(text).toContain(`${ANSWER} 배포는 화요일에 한다`);
    expect(text.length).toBeLessThanOrEqual(300);
  });

  it('NFD 로 저장된 한글도 일치 위치를 찾는다', async () => {
    const text = await sentText(QUERY, LONG_MEMORY.normalize('NFD'));

    expect(text).toContain(ANSWER);
    expect(text.length).toBeLessThanOrEqual(300);
  });

  it('상한 이하 글은 그대로 넘긴다', async () => {
    expect(await sentText(QUERY, '짧은 기억')).toBe('짧은 기억');
  });

  it('겹치는 낱말이 없으면 앞부분을 넘긴다', async () => {
    const doc = '가나다 '.repeat(200);

    expect(await sentText('zzz', doc)).toBe(doc.slice(0, 300));
  });

  it('앞부분만큼 겹치는 구간이 뒤에 또 있어도 앞부분을 넘긴다', async () => {
    const doc = `${ANSWER} 첫 줄. ${'채움 '.repeat(200)}${ANSWER} 끝 줄.`;

    expect(await sentText(ANSWER, doc)).toBe(doc.slice(0, 300));
  });

  it('뒤쪽 구간을 골라도 앞부분의 답은 남긴다', async () => {
    const head = `${ANSWER} 배포는 화요일이다. ${`${ANSWER} 배포 기록. `.repeat(20)}`;
    const doc = `${head}${'채움 '.repeat(900)}회의 일정은 따로 잡는다.`;

    const text = await sentText(`${ANSWER} 배포 일정`, doc);

    expect(text).toContain(`${ANSWER} 배포는 화요일이다`);
    expect(text).toContain('회의 일정은 따로 잡는다');
    expect(text.length).toBeLessThanOrEqual(300);
  });

  it('자른 경계에 이모지 반쪽을 남기지 않는다', async () => {
    const doc = `${'a'.repeat(149)}😀${'b'.repeat(149)}😀${'채움 '.repeat(100)}${ANSWER}`;

    for (const query of [ANSWER, 'zzz']) {
      expect(await sentText(query, doc)).not.toMatch(/\p{Surrogate}/u);
    }
  });

  it('한 창에 들어가는 두 낱말은 함께 넘긴다', async () => {
    const doc = `${'채움 '.repeat(300)}주황고래 ${'사이 '.repeat(38)}화요일 ${'뒤 '.repeat(100)}`;

    const text = await sentText('주황고래 화요일', doc);

    expect(text).toContain('주황고래');
    expect(text).toContain('화요일');
  });

  it('흔한 낱말이 앞에 가득해도 드문 낱말이 있는 구간을 고른다', async () => {
    const doc = `${'배포 기록. '.repeat(60)}${ANSWER} 담당은 마름이다.`;

    expect(await sentText(`${ANSWER} 배포`, doc)).toContain(`${ANSWER} 담당은 마름이다`);
  });
});
