import { describe, expect, it } from 'vitest';

import { redactOutboundJson, redactOutboundTexts } from './outbound-redaction.js';

const VALUE = 'Kx7mQ2vLp9RtW4';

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

  it('가릴 값이 없으면 받은 값과 같다', () => {
    const value = { b: 1, a: ['글\n', { at: new Date('2026-12-01T00:00:00.000Z') }], none: null };
    const { original, redacted } = redactOutboundJson(value);
    expect(redacted).toEqual(original);
    expect(JSON.stringify(redacted)).toBe(JSON.stringify(value));
  });
});
