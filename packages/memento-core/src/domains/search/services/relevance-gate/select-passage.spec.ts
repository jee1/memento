import { describe, expect, it } from 'vitest';
import type { MaskedSpan } from '@memento/agent-integration';
import { WALKED_MARK, selectPassage } from './select-passage.js';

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

  // 대소문자 무시에서 ι 는 결합 문자(U+0345)의 짝이라 `\p{M}` 에 맞는다. 거슬러 볼 때 글자를 지나가면 안 된다
  it('거슬러 보는 결합 문자는 대소문자 무시에서도 글자와 숫자에 맞지 않는다', () => {
    let letters = '';
    for (let code = 0; code <= 0x10ffff; code++) {
      const char = String.fromCodePoint(code);
      if (/[\p{L}\p{N}]/u.test(char)) letters += char;
    }
    expect(letters.match(new RegExp(WALKED_MARK, 'giu'))).toBeNull();
    expect(new RegExp(WALKED_MARK, 'iu').test('\u0316')).toBe(true);
  });

  it('ι 와 결합 문자가 섞인 글에서도 낱말을 찾는다', () => {
    expect(selectPassage('ι\uFE0Fι', filler('ι\uFE0Fι 설명'), 300)).toContain('ι\uFE0Fι 설명');
  });

  it('낱말 길이에 상한을 두고 대리쌍은 가운데서 자르지 않는다', () => {
    const kept = `a${'𠮷'.repeat(63)}`;
    expect(selectPassage(`${kept}${'𠮷'.repeat(20)}`, filler(kept), 400)).toContain(kept);
  });
});

describe('selectPassage 가 표식으로 바꿔 담는 구간', () => {
  const plain = '글 이어짐. '.repeat(20);
  const pick = (query: string, doc: string): string => selectPassage(query, doc, 100, { query: [], doc:
    [...doc.matchAll(/a@b\.co|<[^>]*>/g)].map(({ 0: value, index }) => ({ start: index, end: index + value.length, marker: '[REDACTED:EMAIL]' })) });

  it('가린 값 안의 낱말이 있는 자리를 표식과 함께 담는다', () => {
    expect(pick('마감일', `${plain}<가나다라마바사 마감일> 은 금요일이다. ${plain}`)).toContain('[REDACTED:EMAIL] 은 금요일이다');
    expect(pick('마감일', `${'글 '.repeat(48)}<마감일> ${plain}`)).toContain('[REDACTED:EMAIL]');
  });

  it('가린 자리 뒤의 낱말은 가린 글의 자리로 찾는다', () => {
    expect(pick('마감일', `${'<> '.repeat(14)}마감일 금요일 ${plain}`)).toContain('마감일 금요일');
    expect(pick('마감일', `${`<${'가'.repeat(90)}> `.repeat(3)}마감일 금요일 ${plain}`)).toContain('마감일 금요일');
  });

  it.each([
    ['구간의 앞에', (value: string) => `${plain}<${value}> 배포 일정 ${plain}`],
    ['구간의 뒤에', (value: string) => `${plain}배포 일정 <${value}> ${plain}`],
    ['앞부분에', (value: string) => `<${value}> ${plain.slice(0, 60)}배포 일정 ${plain}`],
    ['글의 끝에', (value: string) => `${plain}배포 일정 <${value}>`],
    ['찾은 자리에', (value: string) => `${plain}<${value} 배포> 일정 ${plain}`],
  ])('%s 담은 값의 길이가 달라도 보낸 글은 같다', (_, make) => {
    const sent = [1, 14, 20, 40, 120].map((length) => pick('배포', make('가'.repeat(length))));
    expect(new Set(sent).size).toBe(1);
    expect(sent[0]).toHaveLength(100);
  });

  it('질의에서 가린 값은 본문에 그대로 적힌 자리도 가리고, 그 값의 낱말은 가린 자리에서만 찾는다', () => {
    const query = 'Kx7mQ2-vLp9RtW4 담당';
    const places = { query: [{ start: 0, end: 15, marker: '[REDACTED:PASSWORD]' }], doc: [] };
    const from = (doc: string): string => selectPassage(query, doc, 100, places);
    expect(from(`${plain}예전 메모 Kx7mQ2-vLp9RtW4 를 붙여 넣음 ${plain}`)).toContain('메모 [REDACTED:PASSWORD] 를 붙여');
    expect(from(`${plain}예전 메모 vLp9RtW4 를 붙여 넣음 ${plain}`)).toBe(plain.slice(0, 100));
    expect(from(`${plain}vLp9RtW4 를 받은 담당 ${plain}`)).toContain('담당');
    expect(selectPassage(query, '메모 Kx7mQ2-vLp9RtW4 와 a@b.co', 100, { ...places, doc: [{ start: 21, end: 27, marker: '[REDACTED:EMAIL]' }] }))
      .toBe('메모 [REDACTED:PASSWORD] 와 [REDACTED:EMAIL]');
    const email = { start: 0, end: 6, marker: '[REDACTED:EMAIL]' };
    expect(selectPassage(query, `a@b.co ${plain}vLp9RtW4 를 받음`, 100, { ...places, doc: [email] })).not.toContain('vLp9');
  });

  it('질의에서 가린 낱말은 가린 자리에 조금이라도 걸친 것만 찾고, 겹친 자리는 표식 하나로 담는다', () => {
    const at = plain.length;
    const from = (doc: string, start: number, end: number): string =>
      selectPassage('마감일정 담당', doc, 100, { query: [{ start: 0, end: 4, marker: '[REDACTED:PHONE]' }], doc: [{ start, end, marker: '[REDACTED:EMAIL]' }] });
    expect(from(`${plain}마감일정 확인 ${plain}`, at + 2, at + 4)).toContain('마감[REDACTED:EMAIL] 확인');
    expect(from(`${plain}<>마감일정 확인 ${plain}`, at, at + 2)).toBe(plain.slice(0, 100));
    const secret = 'Kx7mQ2-vLp9RtW4';
    expect(selectPassage(secret, secret, 100, { query: [{ start: 0, end: 15, marker: '[REDACTED:PASSWORD]' }], doc: [{ start: 0, end: 6, marker: '[REDACTED:EMAIL]' }] }))
      .toBe('[REDACTED:PASSWORD]');
  });

  it('질의에서 가린 값의 끝에 붙은 문장 부호는 본문에 없어도 된다', () => {
    const query = { start: 0, end: 15, marker: '[REDACTED:PASSWORD]' };
    expect(selectPassage('Kx7mQ2vLp9RtW4? 담당', '메모 Kx7mQ2vLp9RtW4 담당', 100, { query: [query], doc: [] })).toBe('메모 [REDACTED:PASSWORD] 담당');
  });

  it('질의에서 가린 값은 끝의 기호까지 표식 하나로 바꾸고, 기호만 다른 값은 저마다의 표식으로 보낸다', () => {
    const asked = (...values: string[]): MaskedSpan[] => {
      let at = 0;
      return values.map((value, i) => {
        const start = at;
        at += value.length + 1;
        return { start, end: start + value.length, marker: `[REDACTED:PASSWORD#${i + 1}]` };
      });
    };
    const from = (doc: string, ...values: string[]): string =>
      selectPassage(values.join(' '), doc, 200, { query: asked(...values), doc: [] });
    expect(from('메모 Vq3xNz8!! 담당', 'Vq3xNz8!!')).toBe('메모 [REDACTED:PASSWORD#1] 담당');
    expect(from('메모 Vq3!@#$% 담당', 'Vq3!@#$%')).toBe('메모 [REDACTED:PASSWORD#1] 담당');
    expect(from('Vq3xNz8! Vq3xNz8$ Vq3xNz8', 'Vq3xNz8', 'Vq3xNz8!', 'Vq3xNz8$'))
      .toBe('[REDACTED:PASSWORD#2] [REDACTED:PASSWORD#3] [REDACTED:PASSWORD#1]');
  });

  it('질의에서 가린 값이 짧거나 더 긴 낱말의 일부면 본문의 글을 바꾸지 않는다', () => {
    const from = (value: string, doc: string): string =>
      selectPassage(`${value} 담당`, doc, 100, { query: [{ start: 0, end: value.length, marker: '[REDACTED:PASSWORD]' }], doc: [] });
    expect(from('1230', '2026-1230 담당')).toBe('2026-1230 담당');
    expect(from('246813', '1246813 담당, 246813a 담당')).toBe('1246813 담당, 246813a 담당');
  });
});
