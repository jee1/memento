import { describe, expect, it } from 'vitest';

import { redactOutboundJson, redactOutboundTexts } from './outbound-redaction.js';

const VALUE = 'Kx7mQ2vLp9RtW4';
/** 이름과 값을 문장이나 코드에 적은 글 */
const sentences = (endings: string[]): string[] => ['비밀번호: ', '비번은 ', '토큰: ', 'API 키: ', '암호는 "', 'password is '].flatMap((name) => {
  const closer = name.endsWith('"') ? '"' : '';
  return endings.map((ending) => `메모(${name}${VALUE}${closer}${ending}, 끝`);
});
const ENDINGS = ["'}", '"]', "';", '`|', '」:', ')}', '\\'];

describe('redactOutboundTexts', () => {
  it('글자 형태가 달라도 같은 값은 같은 번호를 쓰고, 되돌린 값은 NFC 다', () => {
    const [first, second] = ['비밀번호는 겨울바다2026!! 이다', '비밀번호는 여름바다2026!! 이다'];
    const { texts, restore } = redactOutboundTexts([first!, first!.normalize('NFD'), second!]);
    expect(texts[0]).toBe(texts[1]);
    expect(texts[0]).not.toBe(texts[2]);
    expect(texts.map(restore)).toEqual([first, first, second]);
  });

  it('같은 글이 여러 번 들어도 입력과 같은 순서로 돌려준다', () => {
    expect(redactOutboundTexts(['나', '가', '나', 'kim@example.com']).texts).toEqual(['나', '가', '나', '[REDACTED:EMAIL]']);
  });

  it('문장과 코드에 적은 값을 같은 번호로 가리고 그대로 되돌린다', () => {
    const texts = sentences([...ENDINGS, '")']);
    for (const text of [...texts, ...texts.map((one) => JSON.stringify({ memo: one }))]) {
      const { texts: sent, restore } = redactOutboundTexts([text, `다른 글, ${text}`]);
      expect(sent.join('\n'), text).not.toContain(VALUE);
      expect(sent[1], text).toBe(`다른 글, ${sent[0]}`);
      expect(sent.map(restore)).toEqual([text, `다른 글, ${text}`]);
      expect(redactOutboundTexts(sent).texts).toEqual(sent);
    }
  });

  it('한글 이름의 칸을 같은 번호로 가리고 그대로 되돌린다', () => {
    const key = ['sk', 'made', 'up0123456789abcdefABCD'].join('-');
    const texts = [`{"비밀번호": "${VALUE}"}`, `{'비번': '${VALUE}', '토큰': '${key}'}`, JSON.stringify({ body: JSON.stringify({ 토큰: key }) })];
    const { texts: sent, restore } = redactOutboundTexts(texts);
    expect(sent.join('\n')).not.toMatch(new RegExp(`${VALUE}|${key}`));
    expect(sent.map(restore)).toEqual(texts);
    expect(redactOutboundTexts(sent).texts).toEqual(sent);
  });

  it('가린 글을 다시 넣어도 결과가 같다', () => {
    const { texts } = redactOutboundTexts([`비밀번호는 ${VALUE}\\nnext`, '비밀번호는 Qw8otherKe3 이다']);
    expect(texts).toEqual(['비밀번호는 [REDACTED:PASSWORD#1]\\nnext', '비밀번호는 [REDACTED:PASSWORD#2] 이다']);
    expect(redactOutboundTexts(texts).texts).toEqual(texts);
    for (const text of ['토큰: backup1-010-2468-1357.txt', '토큰: Qw8!kim@example.com&a.json']) {
      const { texts: sent, restore } = redactOutboundTexts([text]);
      expect(sent.map(restore)).toEqual([text]);
      expect(sent[0]).toMatch(/^토큰: [^[\]]+\[REDACTED:[A-Z]+\][^[\]]+$/);
    }
    const pair = redactOutboundTexts([JSON.stringify({ memo: `비밀번호: ${VALUE}, 비번: Qw8otherKe3` })]).texts;
    expect(pair).toEqual(['{"memo":"비밀번호: [REDACTED:PASSWORD#1], 비번: [REDACTED:PASSWORD#2]"}']);
    expect(redactOutboundTexts(pair).texts).toEqual(pair);
  });
});

describe('redactOutboundJson', () => {
  it('깊은 칸의 이름과 글도 맞춘 뒤에 가린다', () => {
    let value: unknown = { api_key: VALUE, ['담당 010-2468-1357_집'.normalize('NFD')]: 1, memo: `비밀번호는 ${VALUE} 이다`.normalize('NFD') };
    for (let depth = 0; depth < 100; depth += 1) value = [value];
    const { original, redacted } = redactOutboundJson(value);
    expect(JSON.stringify(original)).toContain('비밀번호는');
    expect(JSON.stringify(redacted)).not.toContain(VALUE);
    expect(JSON.stringify(redacted)).toContain('담당 [REDACTED:PHONE]_집');
  });

  it('JSON 에서도 값의 끝을 같은 기준으로 읽고, 가린 글은 다시 읽힌다', () => {
    for (const text of sentences(ENDINGS)) {
      const body = JSON.stringify({ messages: [{ role: 'user', content: text }], next: '다음' });
      const { redacted } = redactOutboundJson({ text, body, list: [body] });
      expect(JSON.stringify(redacted), text).not.toContain(VALUE);
      const { body: inner, list } = redacted as { body: string; list: string[] };
      for (const one of [inner, ...list]) {
        expect(JSON.parse(one), text).toEqual({ messages: [{ role: 'user', content: expect.stringContaining('[REDACTED:') as string }], next: '다음' });
      }
      expect(redactOutboundJson(redacted).redacted).toEqual(redacted);
    }
  });

  it('비밀이 아닌 문장과 코드는 그대로 보낸다', () => {
    const value = {
      policy: '비밀번호는 "8자 이상"이고 토큰(OAuth2.0)은 따로 받는다.',
      code: '`비밀번호: ${password}`, next',
      body: JSON.stringify({ memo: '비밀번호: docs/security/login', link: '비밀번호: https://example.test/reset' }),
    };
    expect(redactOutboundJson(value).redacted).toEqual(value);
    expect(redactOutboundTexts(Object.values(value)).texts).toEqual(Object.values(value));
  });

  it('한글 이름의 칸을 글과 객체에서 같은 기준으로 읽는다', () => {
    const fields = { 비밀번호: VALUE, 토큰: [VALUE], 'API 키': 48201937, label: '다음' };
    const body = JSON.stringify(fields);
    const { redacted } = redactOutboundJson({ fields, body, list: [JSON.stringify({ body })] });
    expect(JSON.stringify(redacted)).not.toMatch(new RegExp(`${VALUE}|48201937`));
    const sent = redacted as { fields: unknown; body: string; list: string[] };
    const marked = { 비밀번호: expect.stringContaining('[REDACTED:') as string, 토큰: [expect.stringContaining('[REDACTED:') as string], 'API 키': expect.stringContaining('[REDACTED:') as string, label: '다음' };
    for (const one of [sent.fields, JSON.parse(sent.body), JSON.parse((JSON.parse(sent.list[0]!) as { body: string }).body)]) expect(one).toEqual(marked);
    expect(redactOutboundJson(redacted).redacted).toEqual(redacted);
    const plain = { 비밀번호: 'Password', 토큰: 1200, 암호: '8자 이상', 시크릿: true };
    const kept = { plain, body: JSON.stringify(plain) };
    expect(redactOutboundJson(kept).redacted).toEqual(kept);
  });

  it('가릴 값이 없으면 받은 값과 같다', () => {
    const value = { b: 1, a: ['글\n', { at: new Date('2026-12-01T00:00:00.000Z') }], none: null };
    const { original, redacted } = redactOutboundJson(value);
    expect(redacted).toEqual(original);
    expect(JSON.stringify(redacted)).toBe(JSON.stringify(value));
  });
});
