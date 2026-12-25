import { describe, expect, it } from 'vitest';
import { summarizeLinkEvents, type LinkEventRow } from './memory-link-report.js';

const START = Date.now() - 60_000;
const at = (second: number): string => new Date(START + second * 1000).toISOString();

function asked(second: number, memoryId = 'mem_new', similarity = 0.8): LinkEventRow {
  return {
    event_type: 'memory.link.asked',
    created_at: at(second),
    extra_data: JSON.stringify({ memory_id: memoryId, earlier_id: 'mem_old', similarity, candidates: 2 }),
  };
}

function judged(second: number, link: boolean, memoryId = 'mem_new'): LinkEventRow {
  return {
    event_type: 'memory.link.judged',
    created_at: at(second),
    extra_data: JSON.stringify({ memory_id: memoryId, earlier_id: 'mem_old', link }),
  };
}

describe('summarizeLinkEvents', () => {
  it('답 없는 물음은 판정 칸이 비어 있다', () => {
    expect(summarizeLinkEvents([asked(1)])).toEqual({
      asked: 1,
      answered: 0,
      linked: 0,
      answered_without_question: 0,
      skipped_rows: 0,
      pairs: [{
        memory_id: 'mem_new', earlier_id: 'mem_old', similarity: 0.8, candidates: 2,
        asked_at: at(1), judged_at: null, link: null,
      }],
    });
  });

  it('이음과 안 이음을 나눠 센다', () => {
    const report = summarizeLinkEvents([asked(1, 'mem_a'), asked(2, 'mem_b'), judged(3, true, 'mem_a'), judged(4, false, 'mem_b')]);
    expect(report).toMatchObject({ asked: 2, answered: 2, linked: 1 });
    expect(report.pairs.map((pair) => pair.link)).toEqual([true, false]);
  });

  it('같은 짝은 첫 물음과 마지막 답을 쓰고 한 번으로 센다', () => {
    const report = summarizeLinkEvents([asked(1), asked(2, 'mem_new', 0.9), judged(3, true), judged(4, false)]);
    expect(report).toMatchObject({ asked: 1, answered: 1, linked: 0 });
    expect(report.pairs).toEqual([expect.objectContaining({ similarity: 0.8, asked_at: at(1), judged_at: at(4), link: false })]);
  });

  it('물음 없는 답은 짝에 넣지 않고 따로 센다', () => {
    expect(summarizeLinkEvents([judged(1, true), judged(2, true)])).toMatchObject({
      asked: 0, answered: 0, linked: 0, answered_without_question: 1, pairs: [],
    });
  });

  it('깨진 JSON 행은 건너뛰고 센다', () => {
    const broken: LinkEventRow = { event_type: 'memory.link.asked', created_at: at(1), extra_data: '{' };
    expect(summarizeLinkEvents([broken, { ...broken, extra_data: null }, asked(2)])).toMatchObject({ asked: 1, skipped_rows: 2 });
  });

  it('빈 배열이면 모두 0 이다', () => {
    expect(summarizeLinkEvents([])).toEqual({
      asked: 0, answered: 0, linked: 0, answered_without_question: 0, skipped_rows: 0, pairs: [],
    });
  });
});
