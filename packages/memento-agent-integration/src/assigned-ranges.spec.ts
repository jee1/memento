import { describe, expect, it } from 'vitest';

import { applyRanges, type MaskedRange } from './assigned-ranges.js';

const range = (start: number, end: number, quote = ''): MaskedRange => ({ start, end, open: quote, close: quote, rule: 'TOKEN' });
const apply = (text: string, ranges: MaskedRange[]): string => applyRanges(text, ranges, ({ value }) => `<${value}>`);

describe('applyRanges', () => {
  it('겹치는 자리는 가장 뒤의 끝까지 하나로 묶고, 맞닿은 자리는 따로 둔다', () => {
    expect(apply('abcdefgh', [range(3, 6), range(1, 4), range(6, 7)])).toBe('a<bcdef><g>h');
    expect(apply('abcdefgh', [range(1, 7), range(2, 4)])).toBe('a<bcdefg>h');
  });

  it('묶은 자리의 끝이 닫는 따옴표와 다르면 끝까지 값이다', () => {
    expect(apply('a"bc"d', [range(1, 5, '"')])).toBe('a"<bc>"d');
    expect(apply('a"bc"de', [range(1, 5, '"'), range(4, 6)])).toBe('a"<bc"d>"e');
  });
});
