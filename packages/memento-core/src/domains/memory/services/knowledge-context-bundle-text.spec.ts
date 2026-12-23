import { describe, expect, it } from 'vitest';
import type { HybridSearchResult } from '../../search/index.js';
import { fenceServerNotes } from '../../../shared/utils/stored-material-fence.js';
import { renderSummary, sectionTokens, summarizeWithinBudget } from './knowledge-context-bundle-text.js';

const memory = (id: string, content: string) => ({ id, content, type: 'semantic', importance: 0.5, finalScore: 0.9 }) as HybridSearchResult;
const locations = (ids: string[]) => ids.map((_id, index) => `${index + 1}번 기억 첨부 1 (있음): "/in/a.jpg"`);
const noLocations = () => ({ locations: [], partial: [] });

/** 예산을 1씩 늘리며 위치가 있을 때와 없을 때를 견준다 */
function sweep(memories: HybridSearchResult[], from: number, to: number) {
  return Array.from({ length: to - from + 1 }, (_, i) => {
    const budget = from + i;
    const fitted = summarizeWithinBudget(memories, budget, memories.length, (ids) => ({ locations: locations(ids), partial: [] }));
    const plain = summarizeWithinBudget(memories, budget, memories.length, noLocations);
    const used = renderSummary(fitted.rows, true).tokenEstimate + sectionTokens(fenceServerNotes(fitted.notes));
    return { budget, fitted, plain, used };
  });
}

describe('위치 줄과 token_budget (#1937 spec 9.2)', () => {
  const words = (count: number) => Array.from({ length: count }, (_, i) => `${i % 5 ? '낱말' : '길게이어지는낱말들이라잘라도글자가많다'}${i}`).join(' ');
  const many = (count: number, pre: string) => Array.from({ length: count }, (_, i) => memory(`m${i}`, `${pre} ${i} ${words(i % 2 ? 16 : 4)}`));

  it('위치를 실으려고 기억을 빼지 않고, 상한을 넘지 않는다', () => {
    const results = sweep(many(8, '[사진 있음]'), 60, 700);
    for (const { budget, fitted, plain, used } of results) {
      expect(used, `예산 ${budget}`).toBeLessThanOrEqual(budget);
      expect(fitted.rows.length, `예산 ${budget}`).toBeGreaterThanOrEqual(plain.rows.length);
    }
    expect(new Set(results.map(({ fitted }) => fitted.notes.length)).size).toBeGreaterThan(2);
  });

  it('위치를 실은 글에는 첨부 표시가 잘리지 않고 남는다', () => {
    const results = sweep(many(15, '[사진 있음]'), 200, 900);
    for (const { budget, fitted } of results.filter(({ fitted }) => fitted.notes.length > 0)) {
      for (const row of fitted.rows) expect(row.summary, `예산 ${budget}`).toContain('[사진 있음');
    }
    expect(results.some(({ fitted }) => fitted.notes.length > 0)).toBe(true);
  });

  it('기억과 위치 줄이 많아도 요약을 다시 만드는 횟수가 둘의 곱으로 늘지 않는다', () => {
    const memories = many(50, '[사진 있음]');
    let renders = 0;
    summarizeWithinBudget(memories, 300, 50, (ids) => {
      renders += 1;
      return { locations: ids.flatMap((_id, i) => Array.from({ length: 10 }, (_, j) => `${i + 1}번 기억 첨부 ${j + 1}: "/a"`)), partial: [] };
    });
    // 기억 50건을 줄이는 몫(3배)과 위치 줄 500개를 줄이는 몫(3배)의 합. 곱이면 수만 번이다
    expect(renders).toBeLessThan(3 * (50 + 500) + 10);
  });
});
