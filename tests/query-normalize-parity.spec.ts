import { describe, expect, it } from 'vitest';
import { normalizeQuery } from '../packages/memento-client/src/client/search-utils.js';
import { preprocessQuery } from '../packages/memento-core/src/domains/search/algorithms/search-engine/search-engine-fts-query.js';

// 서버는 기호를 빈칸으로 바꾸고 client 는 지운다. 남는 글자만 견준다(#2165)
const letters = (text: string) => text.replace(/[\s_]/g, '').toLowerCase();

describe('검색어 정리: client 와 서버', () => {
  it.each([
    'x!\u0301',
    'x \u314B\u0301',
    '1!\u20E3b',
    '책-\u0301상',
    '#\uFE0Fx',
    'e\u0301!',
    '\u0915\u093F, ok',
    'Köln  東京タワー? сервер! हिन्दी',
    '배포ㅋㅋ ❤\uFE0F 실패ㅠㅠ',
    '배포 (deploy) "server_1"?',
    '1\uFE0F\u20E3 배포',
    'x \u0301y',
  ])('남는 글자가 같다: %j', (input) => {
    expect(letters(normalizeQuery(input))).toBe(letters(preprocessQuery(input)));
  });
});
