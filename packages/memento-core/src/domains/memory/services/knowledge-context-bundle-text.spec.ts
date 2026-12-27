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

describe('저장, 갱신 시각과 token_budget (#2159)', () => {
  const label = '저장 2026-12-01 09:12Z, 갱신 2026-12-20 10:48Z';
  const memories = Array.from({ length: 5 }, (_, i) => memory(`m${i}`, Array.from({ length: 20 + i * 40 }, (_, j) => `낱말${j}`).join(' ')));
  const dates = new Map(memories.map(({ id }) => [id, label]));

  it('시각은 실리는 기억을 바꾸지 않고 서버 표시 줄을 줄이지 않으며, 상한을 넘지 않는다', () => {
    const withDates: boolean[] = [];
    for (let budget = 40; budget <= 1500; budget += 1) {
      const render = (ids: string[]) => ({ locations: locations(ids), partial: [] });
      const plain = summarizeWithinBudget(memories, budget, 5, render);
      const dated = summarizeWithinBudget(memories, budget, 5, render, dates);
      expect(dated.rows.map((row) => row.id), `예산 ${budget}`).toEqual(plain.rows.map((row) => row.id));
      expect(dated.notes.length, `예산 ${budget}`).toBeGreaterThanOrEqual(plain.notes.length);
      const used = renderSummary(dated.rows, true, dated.dates).tokenEstimate + sectionTokens(fenceServerNotes(dated.notes));
      expect(used, `예산 ${budget}`).toBeLessThanOrEqual(budget);
      if (dated.rows.length > 0) withDates.push(dated.dates !== undefined);
    }
    // 시각이 실리는 예산과 빠지는 예산을 모두 지난다
    expect(new Set(withDates)).toEqual(new Set([true, false]));
  });
});

describe('질문 낱말이 많은 문장을 먼저 남긴다', () => {
  const filler = (name: string, count = 30) => Array.from({ length: count }, (_, i) => `${name}${i}`).join(' ') + '.';
  const hit = '배포 태그는 커밋 뒤에 건다.';
  const long = ['첫 문장이다.', filler('앞'), hit, filler('뒤'), '끝 문장이다.'].join('\n');
  const query = '배포 태그';
  const fit = (content: string, sentenceQuery?: string, budget = 45) =>
    summarizeWithinBudget([memory('m1', content)], budget, 1, noLocations, undefined, sentenceQuery);
  const tokens = (fitted: ReturnType<typeof fit>) => renderSummary(fitted.rows, true).tokenEstimate;

  it('질문을 넘긴 때만 가운데 문장을 남기고, 첫 문장은 늘 남기며, 글이 길어지지 않는다', () => {
    const plain = fit(long);
    const picked = fit(long, query);
    expect(plain.rows[0]!.summary).not.toContain(hit);
    expect(picked.rows[0]!.summary).toContain(hit);
    expect(picked.rows[0]!.summary.startsWith('첫 문장이다.')).toBe(true);
    expect(picked.rows[0]!.summary.endsWith('...')).toBe(true);
    expect(tokens(picked)).toBeLessThanOrEqual(tokens(plain));
  });

  it('맞는 낱말이 없거나 안 잘린 기억이면 그대로다', () => {
    expect(fit(long, '전혀다른낱말')).toEqual(fit(long));
    const short = `첫 문장이다. ${hit}\n`;
    expect(fit(short, query)).toEqual(fit(short));
  });

  it('질문 낱말이 든 문장이 너무 길어 안 들어가면 그대로다', () => {
    const tooLong = ['제목.', `배포 태그 ${filler('긴')}`, filler('뒤'), '끝.'].join('\n');
    expect(fit(tooLong, query)).toEqual(fit(tooLong));
  });

  it('첨부 표시를 잃지 않는다', () => {
    const summary = fit(`[사진 있음, 거기서 읽은 글은 뺌] ${long}`, query).rows[0]!.summary;
    expect(summary.startsWith('[사진 있음')).toBe(true);
    expect(summary).toContain(hit);
  });

  it('고른 문장이 항목 머리 모양이면 「> 」 를 붙이고, 그 글자까지 세어 길이를 지킨다', () => {
    const content = ['첫 문장이다.', filler('앞'), ...Array.from({ length: 20 }, (_, i) => `## ${i + 2}. 배포 태그 😀😀`), filler('뒤')].join('\n');
    const picked = fit(content, query, 60);
    const text = renderSummary(picked.rows, true).formattedPrompt;
    expect(text).toContain('\n> ## 2.');
    expect(text.match(/^## \d+\./gm)).toHaveLength(1);
    for (let budget = 40; budget <= 120; budget += 1) {
      const lengths = [query, undefined].map((q) => renderSummary(fit(content, q, budget).rows, true).formattedPrompt.length);
      expect(lengths[0], `예산 ${budget}`).toBeLessThanOrEqual(lengths[1]!);
      const summary = fit(content, query, budget).rows[0]?.summary ?? '...';
      expect(summary.isWellFormed() && summary.endsWith('...'), `예산 ${budget}`).toBe(true);
    }
  });

  it('말줄임표가 붙어 항목 머리 모양이 되는 줄도 세어, 예산과 꺼진 때의 길이를 넘지 않는다', () => {
    for (const before of [11, 30]) {
      const content = ['첫 문장이다.', filler('앞', before), '배포 태그\n## 7', filler('뒤'), '끝.'].join('\n');
      for (let budget = 25; budget <= 90; budget += 1) {
        const [on, off] = [query, undefined].map((q) => renderSummary(fit(content, q, budget).rows, true));
        expect(on!.formattedPrompt.length, `앞 ${before}, 예산 ${budget}`).toBeLessThanOrEqual(off!.formattedPrompt.length);
        expect(on!.tokenEstimate, `앞 ${before}, 예산 ${budget}`).toBeLessThanOrEqual(budget);
      }
    }
  });

  it('공백만 있는 긴 본문이면 그대로다', () => {
    for (const blank of [' '.repeat(3000), '\n'.repeat(3000), ' \n'.repeat(1500)]) {
      expect(fit(blank, query)).toEqual(fit(blank));
    }
  });

  it('질문 낱말은 앞에서 100개까지만 센다', () => {
    const others = (count: number) => Array.from({ length: count }, (_, i) => `없${1000 + i}말`).join(' ');
    expect(fit(long, `${others(99)} 배포`).rows[0]!.summary).toContain(hit);
    expect(fit(long, `${others(100)} 배포`)).toEqual(fit(long));
  });

  it('시각을 붙인 결과와 함께 내는 다른 두 결과에도 적용한다', () => {
    const memories = [memory('m1', long), memory('m2', long)];
    const dates = new Map(memories.map(({ id }) => [id, '저장 2026-12-01 09:12Z']));
    const fitted = summarizeWithinBudget(memories, 90, 2, noLocations, dates, query);
    for (const part of [fitted, fitted.undated!, fitted.tight!]) {
      expect(part.rows.map((row) => row.summary.includes(hit))).toEqual([true, true]);
    }
  });
});
