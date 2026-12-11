import { describe, expect, it } from 'vitest';
import { SearchEngine } from '../search-engine.js';
import { SearchRanking } from '../search-ranking.js';
import {
  cleanupTestDatabase,
  createTestMemory,
  setupTestDatabase,
} from '../../../../test/helpers/test-database.js';
import { getRankingWeights } from '../../../../shared/config/ranking-weights-loader.js';
import { applyRanking, ftsRankToRelevance } from './search-engine-ranking.js';
import type { SearchEngineRow } from './search-engine.types.js';
import { sqliteRepositoryProvider } from '../../../../infrastructure/database/factories/sqlite-repository-provider.js';

function row(id: string, ftsRank: number, content = `memory ${id} about recall`): SearchEngineRow {
  return {
    id,
    content,
    type: 'semantic',
    importance: 0.5,
    created_at: '2024-01-01T00:00:00.000Z',
    pinned: 0,
    tags: '[]',
    fts_rank: ftsRank,
  };
}

describe('applyRanking FTS5 BM25 contract (#787)', () => {
  it('maps signed FTS5 rank to (0, 1) relevance while keeping lower rank better', () => {
    expect(ftsRankToRelevance(0)).toBeNull();
    expect(ftsRankToRelevance(Number.NaN)).toBeNull();
    const best = ftsRankToRelevance(-12);
    const mid = ftsRankToRelevance(-4);
    const weak = ftsRankToRelevance(-0.5);
    expect(best).toBeGreaterThan(mid ?? 0);
    expect(mid).toBeGreaterThan(weak ?? 0);
    expect(best).toBeLessThan(1);
    expect(weak).toBeGreaterThan(0);
  });

  it('온도가 실제 bm25 rank 구간의 동적 범위를 넓혀야 함 (#1079)', () => {
    const rankBest = -19.756;
    const rankWeak = -2.401;
    const relBestT1 = ftsRankToRelevance(rankBest, 1)!;
    const relWeakT1 = ftsRankToRelevance(rankWeak, 1)!;
    const rangeT1 = relBestT1 - relWeakT1;
    const relBestT10 = ftsRankToRelevance(rankBest, 10)!;
    const relWeakT10 = ftsRankToRelevance(rankWeak, 10)!;
    const rangeT10 = relBestT10 - relWeakT10;
    expect(rangeT10).toBeGreaterThanOrEqual(rangeT1 * 3);
    expect(relBestT10).toBeGreaterThan(relWeakT10);
  });

  it('인자를 생략하면 설정의 fts_relevance.temperature 를 쓴다 (#1079)', () => {
    const temperature = getRankingWeights().fts_relevance.temperature;
    expect(ftsRankToRelevance(-10)).toBe(ftsRankToRelevance(-10, temperature));
  });

  it('treats fts_rank 0 as missing BM25 (empty-query sentinel)', () => {
    const ranking = new SearchRanking();
    const items = applyRanking(
      ranking,
      [row('lexical', 0), row('bm25', -8)],
      'recall',
    );

    expect(items[0]?.id).toBe('bm25');
  });

  it('treats negative FTS5 rank as valid BM25 and keeps lower rank first', () => {
    const ranking = new SearchRanking();
    const items = applyRanking(
      ranking,
      [row('worse', -1), row('best', -12)],
      'recall',
    );

    expect(items[0]?.id).toBe('best');
    expect(items[1]?.id).toBe('worse');
    expect(items[0]?.score ?? 0).toBeGreaterThan(items[1]?.score ?? 0);
  });

  it('scores LIKE fallback rows saved as NFD like their NFC form (#2026)', () => {
    const ranking = new SearchRanking();
    const nfdRow = { ...row('nfd', 0, '배나무 가지치기 일지'.normalize('NFD')), tags: JSON.stringify(['배나무'.normalize('NFD')]) };
    const nfcRow = { ...row('nfc', 0, '배나무 가지치기 일지'), tags: JSON.stringify(['배나무']) };
    const [nfd, nfc] = [applyRanking(ranking, [nfdRow], '배나무')[0], applyRanking(ranking, [nfcRow], '배나무')[0]];
    expect(nfd.score).toBeGreaterThan(0);
    expect(nfd.score).toBe(nfc.score);
  });

  it('preserves BM25 order when converting signed rank to relevance', () => {
    const ranking = new SearchRanking();
    const items = applyRanking(
      ranking,
      [
        row('mid', -4, 'alpha funnel notes'),
        row('best', -20, 'beta production recall'),
        row('weak', -0.5, 'gamma kitchen recipe'),
      ],
      'recall',
    );

    expect(items.map((item) => item.id)).toEqual(['best', 'mid', 'weak']);
  });

  it('keeps the rest of the result set when one tags value is malformed JSON (#1390)', () => {
    const ranking = new SearchRanking();
    const items = applyRanking(
      ranking,
      [
        { ...row('good', -8), tags: '["keep"]' },
        { ...row('broken', -4), tags: '{not-json' },
      ],
      'recall',
    );

    expect(items.map((item) => item.id).sort()).toEqual(['broken', 'good']);
    expect(items.find((item) => item.id === 'good')?.tags).toEqual(['keep']);
    expect(items.find((item) => item.id === 'broken')?.tags).toEqual([]);
  });
});

describe('text lane score for fusion handoff (#1393)', () => {
  it('keeps applyRanking score in [0, 1] even when fact metadata would boost past 1', () => {
    const ranking = new SearchRanking();
    const temperature = getRankingWeights().fts_relevance.temperature;
    const ftsRank = -50 * temperature;
    const items = applyRanking(
      ranking,
      [
        {
          ...row('hot-fact', ftsRank, 'production recall funnel bm25 contract'),
          importance: 1.0,
          created_at: new Date().toISOString(),
          pinned: 1,
          num_times: 10_000,
          last_mentioned_at: new Date().toISOString(),
        },
      ],
      'recall',
    );

    const score = items[0]?.score ?? Number.NaN;
    expect(score).toBeGreaterThanOrEqual(0);
    expect(score).toBeLessThanOrEqual(1);
  });

  it('passes BM25 sigmoid relevance as score when fts_rank is present (no composite/factBoost)', () => {
    const ranking = new SearchRanking();
    const temperature = getRankingWeights().fts_relevance.temperature;
    const ftsRank = -50 * temperature;
    const bm25 = ftsRankToRelevance(ftsRank, temperature)!;
    const items = applyRanking(
      ranking,
      [
        {
          ...row('hot-fact', ftsRank, 'production recall funnel bm25 contract'),
          importance: 1.0,
          created_at: new Date().toISOString(),
          pinned: 1,
          num_times: 10_000,
          last_mentioned_at: new Date().toISOString(),
        },
      ],
      'recall',
    );

    expect(items[0]?.score).toBeCloseTo(bm25, 12);
  });

  it('uses lexical relevance as score when fts_rank is 0', () => {
    const ranking = new SearchRanking();
    const content = 'memory lexical about recall';
    const query = 'recall';
    const createdAt = new Date().toISOString();
    const lexical = ranking.calculateRelevance({ query, content, tags: [] });
    const composite = ranking.calculateFinalScore({
      relevance: lexical,
      recency: ranking.calculateRecency(new Date(createdAt)),
      importance: ranking.calculateImportance(1, true, 'semantic'),
      feedback_score: 0.5,
    });
    const items = applyRanking(
      ranking,
      [
        {
          ...row('lexical', 0, content),
          importance: 1,
          created_at: createdAt,
          pinned: 1,
        },
      ],
      query,
    );

    const score = items[0]?.score ?? Number.NaN;
    expect(score).toBeGreaterThanOrEqual(0);
    expect(score).toBeLessThanOrEqual(1);
    expect(score).toBeCloseTo(lexical, 12);
    expect(Math.abs(score - composite)).toBeGreaterThan(0.05);
  });
});

describe('SearchEngine FTS5 BM25 (#787)', () => {
  it('returns the best FTS5 match first on a real in-memory index', async () => {
    const db = await setupTestDatabase();
    try {
      createTestMemory(db, {
        id: 'best',
        type: 'semantic',
        content: 'memento production recall funnel bm25 contract',
        importance: 0.5,
      });
      createTestMemory(db, {
        id: 'noise',
        type: 'semantic',
        content: 'unrelated cooking recipe pasta tomato basil',
        importance: 0.5,
      });

      const engine = new SearchEngine(sqliteRepositoryProvider);
      const result = await engine.search(db, {
        query: 'memento production recall funnel bm25',
        limit: 10,
        omit_feedback_in_ranking: true,
      });

      expect(result.items[0]?.id).toBe('best');
    } finally {
      cleanupTestDatabase(db);
    }
  });
});
