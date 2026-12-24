import { describe, expect, it } from 'vitest';
import { selectPassage } from './select-passage.js';

describe('selectPassage 다른 언어의 검색어 (#2165)', () => {
  it.each([
    ['일본어', '東京タワー', '東京タワー は金曜に見学する'],
    ['러시아어', 'сервер', 'Сервер перезапустили ночью'],
    ['힌디어', 'हिन्दी', 'हिन्दी दस्तावेज़ तैयार है'],
  ])('%s 낱말이 뒤에만 있으면 그 구간을 함께 넘긴다', (_language, query, answer) => {
    const doc = `${'앞쪽 기록. '.repeat(60)}${answer}. ${'뒤쪽 기록. '.repeat(60)}`;
    expect(selectPassage(query, doc, 300)).toContain(answer);
  });

  it('결합 문자 뒤는 낱말 첫머리로 보지 않는다', () => {
    const doc = `${'앞쪽 기록. '.repeat(60)}पानी दो. ${'뒤쪽 기록. '.repeat(60)}`;
    expect(selectPassage('नी', doc, 300)).not.toContain('पानी');
  });
});
