import { describe, expect, it } from 'vitest';
import { normalizeQuery } from './search-utils.js';

describe('normalizeQuery', () => {
  it('영문, 한글 밖의 글자를 남긴다 (#2165)', () => {
    expect(normalizeQuery('  Köln  東京タワー? сервер! हिन्दी ')).toBe('köln 東京タワー сервер हिन्दी');
  });

  it('한글 낱자와 이모지 변형 선택자는 전처럼 지운다', () => {
    expect(normalizeQuery('배포ㅋㅋ ❤\uFE0F 실패ㅠㅠ')).toBe('배포  실패');
  });

  it('문장 부호는 전처럼 지운다', () => {
    expect(normalizeQuery('배포 (deploy) "server_1"?')).toBe('배포 deploy server_1');
  });
});
