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

describe('selectPassage 섞인 낱말과 긴 낱말 (#2165)', () => {
  const filler = (answer: string): string => `${'앞쪽 기록. '.repeat(60)}${answer}. ${'뒤쪽 기록. '.repeat(60)}`;

  it('다른 글자와 붙여 쓴 영문 낱말이 뒤에만 있으면 그 구간을 함께 넘긴다', () => {
    expect(selectPassage('Dockerの再起動方法', filler('Docker 재시작 절차'), 300)).toContain('Docker 재시작 절차');
  });

  it('이모지 변형 선택자 바로 뒤의 낱말도 찾는다', () => {
    expect(selectPassage('주의', filler('⚠️주의 사항은 여기'), 300)).toContain('⚠️주의 사항은 여기');
  });

  it('키캡 이모지 바로 뒤의 낱말도 찾는다', () => {
    expect(selectPassage('배포', filler('1️⃣배포 순서는 여기'), 300)).toContain('1️⃣배포 순서는 여기');
  });

  // 대소문자 무시에서 ι 는 결합 문자(U+0345)의 짝이다. 거슬러 보는 거리가 글 길이를 따라 늘면 제한 시간을 넘긴다
  it('ι 와 결합 문자가 번갈아 나오는 긴 글에서도 낱말마다 거슬러 보는 거리가 늘지 않는다', () => {
    const doc = 'ι\uFE0F'.repeat(60_000);
    expect(selectPassage('ι\uFE0Fι', doc, 300)).toContain('ι');
  }, 5_000);

  it('낱말 길이에 상한을 두고 대리쌍은 가운데서 자르지 않는다', () => {
    const kept = `a${'𠮷'.repeat(63)}`;
    expect(selectPassage(`${kept}${'𠮷'.repeat(20)}`, filler(kept), 400)).toContain(kept);
  });
});
