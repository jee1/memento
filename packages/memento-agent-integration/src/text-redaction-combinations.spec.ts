import { describe, expect, it } from 'vitest';
import { redactText } from './text-redaction.js';

/**
 * 이름, 안쪽 이름, 구분, 줄바꿈, 따옴표, 명령 치환을 엮은 글에 값이 남지 않는지 본다.
 * 값은 모두 지어낸 것이다. 저장소의 비밀 값 검사에 걸리지 않게 이어 붙여 만든다.
 */
const VALUES = [['Zx9', 'made', 'upQ7'].join(''), ['Correct', 'Horse'].join(''), ['made', '-up_', 'Pw!8'].join('')];

const OUTER_NAMES = [
  'password', 'token', 'credentials', 'secrets', 'api_key', 'pwd', 'authorization', 'access_token', 'key', 'DB_PASSWORD', '--password', '"password"',
];
const INNER_NAMES = [
  'password', 'db2.password', 'oauth2-token', 'k8s.token', 'x509-password', '-password', '$db-password', 'app/password', 'kv/prod/token',
  'prod@password', 'ec2-api-key', 'x-auth0-token', 's3_secret', '"db2.password"', "'token'", `${'long.'.repeat(14)}password`,
];
const SEPARATORS = [':', ': ', '=', ' = ', ' : ', ':\n  ', ':\r\n  ', '=\n', ':\n\t', '==', '=>'];
const INNER_SEPARATORS = [': ', '=', ' = ', ':\n    '];
const WRITTEN_VALUES = [
  'V', '"V"', "'V'", "'$V'", '"$(echo V)"', '"$(printf %s V)"', "\"$(echo 'V' | base64 -d)\"", '"${X:-V}"', '""V""', '"$DB_HOST""V"',
  'Bearer V', '{token:V}', '[V]', '<V>', 'getIt(V)', 'V()', 'env.V',
];

function remaining(texts: Iterable<[text: string, value: string]>): { total: number; left: string[] } {
  const left: string[] = [];
  let total = 0;
  for (const [text, value] of texts) {
    total += 1;
    if (redactText(text).includes(value)) left.push(text);
  }
  return { total, left: left.slice(0, 20) };
}

function* named(written: string): Generator<[string, string]> {
  for (const outer of OUTER_NAMES) {
    for (const separator of SEPARATORS) {
      for (const value of VALUES) yield [outer + separator + written.replace('V', () => value), value];
    }
  }
}

function* nested(written: string): Generator<[string, string]> {
  for (const outer of OUTER_NAMES) {
    for (const [index, separator] of SEPARATORS.entries()) {
      for (const [order, inner] of INNER_NAMES.entries()) {
        for (const innerSeparator of INNER_SEPARATORS) {
          const value = VALUES[(index + order) % VALUES.length] ?? '';
          yield [outer + separator + inner + innerSeparator + written.replace('V', () => value), value];
        }
      }
    }
  }
}

describe('이름과 값을 엮은 글', () => {
  it.each(WRITTEN_VALUES)('이름 하나에 붙은 %s 는 남지 않는다', (written) => {
    const { total, left } = remaining(named(written));
    expect(left).toEqual([]);
    expect(total).toBe(OUTER_NAMES.length * SEPARATORS.length * VALUES.length);
  });

  it.each(WRITTEN_VALUES)('안쪽 이름에 붙은 %s 는 남지 않는다', (written) => {
    const { total, left } = remaining(nested(written));
    expect(left).toEqual([]);
    expect(total).toBe(OUTER_NAMES.length * SEPARATORS.length * INNER_NAMES.length * INNER_SEPARATORS.length);
  });

  it.each(VALUES)('들여 쓴 묶음의 값은 남지 않는다: %s', (value) => {
    for (const newline of ['\n', '\r\n']) {
      for (const inner of INNER_NAMES) {
        const text = ['app:', `  user: admin`, '  credentials:', `    ${inner}: ${value}`, '    port: 5432'].join(newline);
        const output = redactText(text);
        expect(output).not.toContain(value);
        expect(output).toContain('user: admin');
        expect(output).toContain('port: 5432');
      }
    }
  });
});
