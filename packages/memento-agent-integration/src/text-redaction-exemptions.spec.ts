import { describe, expect, it } from 'vitest';
import { isCodeReference } from './text-redaction-exemptions.js';

const judge = (before: string, value: string, after = ')'): boolean =>
  isCodeReference(before + value + after, before.length, before.length + value.length);

describe('isCodeReference', () => {
  it('코드의 인자나 선언에 적은 참조와 호출을 알아본다', () => {
    for (const before of ['f(a,token=', 'f({id:b.id,token:', 'const a={b:c,token:']) {
      for (const value of ['req.token', 'session?.token', 'readToken()']) expect(judge(before, value), before + value).toBe(true);
    }
  });

  it('코드가 아닌 줄, 이름이 없는 자리, 글자 값이 든 자리는 참조로 보지 않는다', () => {
    expect(judge('a,token=', 'req.token', '')).toBe(false);
    expect(judge('f(a,', 'req.token')).toBe(false);
    expect(judge('f(a,token=', ['Qz7', 'xW4', 'vK9'].join('') + '.token')).toBe(false);
    expect(judge('f(a,token=', '"req.token"')).toBe(false);
  });

  it('읽은 값이 받은 자리보다 짧으면 참조로 보지 않고, 멤버 참조 뒤의 닫는 괄호는 여덟 자까지 받는다', () => {
    expect(judge('f(a,token=', 'req.token 다른 글')).toBe(false);
    expect(judge('f(a,token=', 'req.token', ')'.repeat(8))).toBe(true);
    expect(judge('f(a,token=', 'req.token', ')'.repeat(9))).toBe(false);
  });
});
