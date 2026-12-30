import { describe, expect, it } from 'vitest';
import { redactOutboundText } from './outbound-patterns.js';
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

/** 앞의 이름, 앞의 값, 구분, 다음 이름을 엮는다. 다음 이름마다 규칙이 다르다. */
const LEADING_NAMES = ['토큰: ', '비밀번호: ', '암호: ', 'password: ', 'DB_PASSWORD=', '--token ', '--password ', 'curl -u admin:'];
const LEADING_VALUES = [['010', '2468', '1357'].join(' '), ['010', '2468', '1357'].join('-'), VALUES[0] ?? ''];
const DIGITS = ['2468', '1357'].join('');
const MARKS = [',', ';', '/', '|', ')', ']', '}', '.', '<br>', '),'];
const FOLLOWING_NAMES = [
  '비밀번호는 ', '비번 ', '토큰: ', 'API 키: ', 'password is ', 'passcode is: ', '--password ', '--db-token ', '--api-key ', 'Bearer ', 'curl -u admin:',
];
const FOLLOWING_VALUE = ['Kx7mQ2vL', 'p9RtW4aB', '3cD'].join('');
const SHORT_VALUE = ['Ab12', 'xy'].join('!');
const DASHES = ['-', '\u2010', '\u2013', '\u2014', '\u2212', '\uff0d'];
const PATHS: Array<[string, (text: string) => string]> = [['저장하는 글', redactText], ['보내는 글', redactOutboundText]];

describe.each(PATHS)('이름과 값을 여러 번 적은 %s', (_path, redact) => {
  it.each(FOLLOWING_NAMES)('앞의 값과 %s 뒤의 값이 모두 남지 않는다', (following) => {
    const left: string[] = [];
    for (const leading of LEADING_NAMES) {
      for (const value of [...LEADING_VALUES, DIGITS]) {
        for (const mark of [...MARKS, ...MARKS.map((one) => `${one} `)]) {
          const output = redact(`${leading}${value}${mark}${following}${FOLLOWING_VALUE}`);
          // 숫자뿐인 앞의 값은 이름에 따라 비밀로 보지 않기도 한다.
          if (output.includes(FOLLOWING_VALUE) || (value !== DIGITS && output.includes(value))) left.push(leading + value + mark + following);
        }
      }
    }
    expect(left).toEqual([]);
  });

  it.each(['비밀번호:', '비번=', '토큰은', 'API 키:', '인증 키=', 'DB_PASS= ', 'pass: "', '주민번호 ', '주민번호:'])('앞의 값과 %s 를 이어 적어도 모두 남지 않는다', (following) => {
    const last = following.startsWith('주민번호') ? ['900101', '1234567'].join(' ') : FOLLOWING_VALUE;
    for (const leading of ['토큰: ', '비밀번호는 ', 'password is ', 'password: ', '--token ']) {
      for (const mark of MARKS) {
        const output = redact(`${leading}${VALUES[0]}${mark}${following}${last}${following.endsWith('"') ? '"' : ''}`);
        expect(output).not.toContain(VALUES[0]);
        expect(output).not.toContain(last);
      }
    }
  });

  it.each(['DB_PASS: ', 'password is ', '비밀번호: ', 'Bearer '])('%s 뒤의 짧은 값에 다음 이름이 붙어도 함께 가린다', (leading) => {
    const short = { 'DB_PASS: ': 'a1b', '비밀번호: ': 'a1b', 'Bearer ': 'a1b2' }[leading] ?? 'a1b2!';
    const output = redact(`${leading}${short}/--db-password ${FOLLOWING_VALUE}`);
    expect(output).not.toContain(short);
    expect(output).not.toContain(FOLLOWING_VALUE);
  });

  it('따옴표로 싼 문장이 이어져도 값이 남지 않는다', () => {
    for (const leading of [`--password ${VALUES[0]},`, `password="${VALUES[0]}"`, `password="${VALUES[0]}",`]) {
      for (const quote of ['"', "'"]) {
        const output = redact(`${leading}"password is ${quote === '"' ? '' : quote}${FOLLOWING_VALUE}${quote === '"' ? '' : quote}"`);
        expect(output).not.toContain(VALUES[0]);
        expect(output).not.toContain(FOLLOWING_VALUE);
      }
    }
  });

  it('구분 기호는 그대로 두고, 두 번 거쳐도 결과가 같다', () => {
    for (const mark of [...MARKS, '&', '=', '(']) {
      for (const following of FOLLOWING_NAMES) {
        for (const value of LEADING_VALUES) {
          const once = redact(`토큰: ${value}${mark}${following}${FOLLOWING_VALUE}`);
          expect(redact(once)).toBe(once);
        }
      }
      const [leading, following] = [LEADING_NAMES[0], FOLLOWING_NAMES[1]];
      if (mark !== '=') expect(redact(leading + VALUES[0] + mark + following + FOLLOWING_VALUE)).toBe(`${leading}[REDACTED:TOKEN]${mark}${following}[REDACTED:PASSWORD]`);
    }
  });

  it('따옴표 안의 값은 이름처럼 적은 글을 지나 닫는 따옴표까지 본다', () => {
    for (const mark of [')("', ',"', '),"']) expect(redact(`pass: "${FOLLOWING_VALUE}${mark}토큰: `)).not.toContain(FOLLOWING_VALUE);
  });

  it('괄호 안에 이름과 값을 적어도 두 번 거친 결과가 같다', () => {
    for (const inner of ['--token=', 'password=']) {
      const once = redact([OUTER_NAMES[1], ': ', VALUES[0], '(', inner, VALUES[1], ')("', FOLLOWING_NAMES[3], FOLLOWING_VALUE].join(''));
      expect(once).not.toContain(FOLLOWING_VALUE);
      expect(redact(once)).toBe(once);
    }
  });

  it('숫자뿐인 값도 뒤에 영문 이름이 붙으면 함께 가린다', () => {
    for (const leading of ['토큰: ', 'password is ']) {
      for (const mark of MARKS) {
        for (const following of ['password is ', '--password ']) {
          expect(redact(`${leading}${DIGITS}${mark}${following}${FOLLOWING_VALUE}`)).not.toContain(DIGITS);
        }
      }
    }
  });

  it.each(['\f', '\v', '\u1680', '\u2005', '\u2028', '\u2029', '\u205f'])('값 뒤의 빈칸이 %j 여도 값이 남지 않는다', (blank) => {
    for (const leading of [LEADING_NAMES[1], '비밀번호는 ', 'password is ']) {
      for (const mark of ['', ',', '.']) {
        expect(redact(leading + SHORT_VALUE + mark + blank)).toBe(`${leading}[REDACTED:PASSWORD]${mark}${blank}`);
      }
    }
  });

  it('기호로만 된 값도 뒤에 이름이 붙으면 따로 적었을 때처럼 가린다', () => {
    const value = ['****', '!@#', '$%^'].join('');
    for (const leading of LEADING_NAMES.slice(0, 3)) {
      for (const mark of MARKS) {
        const output = redact(leading + value + mark + FOLLOWING_NAMES[6] + FOLLOWING_VALUE);
        expect(output).not.toContain('!@#');
        expect(output).not.toContain(FOLLOWING_VALUE);
      }
    }
  });

  it('묶음의 닫는 괄호 뒤에 이름이 붙어도 괄호는 두고 값만 가린다', () => {
    for (const [open, close] of [['{', '}'], ['(', ')'], ['[', ']']] as const) {
      for (const mark of ['/', ',', ';']) {
        const [name, following] = [OUTER_NAMES[0], FOLLOWING_NAMES[1]];
        expect(redact([open, name, '=', VALUES[0], close, mark, following, FOLLOWING_VALUE].join('')))
          .toBe(`${open}${name}=[REDACTED:PASSWORD]${close}${mark}${following}[REDACTED:PASSWORD]`);
      }
    }
  });

  it.each(['password is:', 'passcode is:'])('%s 를 거듭 적어도 값이 남지 않는다', (name) => {
    for (const following of ['password is ', 'passcode is: ']) {
      expect(redact(name + following + FOLLOWING_VALUE)).not.toContain(FOLLOWING_VALUE);
    }
  });

  it.each(DASHES)('번호의 줄표가 %s 여도 이웃한 값이 남지 않는다', (dash) => {
    const number = ['010', '2468', '1357'].join(dash);
    for (const name of ['비밀번호: ', '토큰: ', 'password is ', 'password: ']) {
      for (const mark of ['/', ',', ';', '|', '+']) {
        expect(redact(`${name}${FOLLOWING_VALUE}${mark}${number}`)).not.toContain(FOLLOWING_VALUE);
      }
    }
  });
});

describe('이름을 이어 적었지만 값이 없는 글', () => {
  it.each([
    '설정/비밀번호 정책, 인증/토큰 갱신, 화면(비밀번호 변경)',
    '담당:비번 근무표, 버전 1.4.2/토큰 수 1200',
    'see docs/password is optional; auth,password is required.',
    '`npm run login`,--token 은 선택 항목, a|--password 는 필수 항목',
    '방식(Bearer 인증), 도구/curl 사용법',
    'const user = req.body.token,password is hashed later',
    '비밀번호 step2/토큰 갱신 화면, 비밀번호 bcrypt12/토큰 JWT 방식',
    'API 키: v1.2.3,토큰 갱신',
    'password is sha256-hashed/password is optional',
    'password is v2,비번 변경 / 비밀번호는 v3/토큰 만료',
    'tests/pass: 3, unit_pass= 12, 1200/pass: 7',
    '비밀번호: ***/--token 확인',
    '비밀번호: ***,password is 확인',
    '비밀번호: [REDACTED:PASSWORD]/--token 확인, password is [REDACTED:PASSWORD],--token 확인',
    'DB_PASS: [REDACTED:PASSWORD]/--token 확인',
    ['DB_PASS: ', '[REDACTED:PHONE]', '=토큰 확인'].join(''),
    '2026-12-30 14:00,토큰 만료 /비밀번호 변경 14:30, #464;토큰 한도 32000',
  ])('그대로 둔다: %s', (text) => {
    for (const [, redact] of PATHS) expect(redact(text)).toBe(text);
  });

  it.each(['null', 'string', '****', '${PW}', 'JWT', 'ok', '8'])('값이 아닌 %s 에 이름을 이어 적어도 그대로 둔다', (word) => {
    for (const mark of ['/', ',', ';', '|', '(', '),(', '},{', '],[']) {
      for (const following of ['토큰:', '토큰: ', '비번 ']) {
        const text = `비밀번호: ${word}${mark}${following}${word}`;
        for (const [, redact] of PATHS) expect(redact(text)).toBe(text);
      }
    }
  });

  it.each(['${TOKEN}', '{{token}}', '{{vault:token}}', '<token>', 'env["TOKEN"]', '***'])('참조와 자리 표시 %s 뒤에 이름이 붙어도 그대로 둔다', (reference) => {
    for (const name of ['비밀번호: ', '토큰: ', 'password=', '--token=']) {
      for (const mark of ['/', ',', ';', '|', ')']) {
        for (const following of ['비번 확인', '토큰: 확인']) {
          const text = name + reference + mark + following;
          // 띄어 적었을 때 그대로 두는 글이면 붙여 적어도 그대로 둔다.
          if (redactText(`${name}${reference}, ${following}`) !== `${name}${reference}, ${following}`) continue;
          for (const [, redact] of PATHS) expect(redact(text)).toBe(text);
        }
      }
    }
  });
});
