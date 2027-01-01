import { describe, expect, it } from 'vitest';
import { redactOutboundText } from './outbound-patterns.js';
import { redactText } from './text-redaction.js';

/**
 * 이름, 구분, 값, 값 뒤의 글을 엮어 값이 끝나는 자리를 같은 기준으로 읽는지 본다.
 * 값은 모두 지어낸 것이다. 저장소의 비밀 값 검사에 걸리지 않게 이어 붙여 만든다.
 */
const VALUE = ['Zx9', 'made', 'upQ7'].join('');
/** 이어 적은 둘째 값 */
const OTHER = ['Qd7', 'rive', 'rK2m'].join('');
const OTHER_VALUES = [['made', '-up_', 'Pw!8'].join(''), ['k3#', 'Made', 'Up$2'].join('')];
const PATHS: Array<[string, (text: string) => string]> = [['저장하는 글', redactText], ['보내는 글', redactOutboundText]];

const KOREAN_NAMES = [
  '비밀번호', '비번', '패스워드', '암호', '토큰', '시크릿', 'API 키', 'API키', '인증 키', '접속 키', '비밀 키', '액세스 키', '보안 키',
  '비밀 번호', 'Secret 키', '토큰 값', '시크릿 키', '클라이언트 시크릿 키', '암호 키', '암호키', '서비스 키',
];
const ENGLISH_NAMES = ['password is', 'passphrase is', 'passcode is'];
const NAMES = [
  ...KOREAN_NAMES.flatMap((name) => [': ', ':', '=', ' = ', '는 ', '은 ', ' '].map((separator) => name + separator)),
  ...ENGLISH_NAMES.flatMap((name) => [' ', ': '].map((separator) => name + separator)),
];
const REPRESENTATIVE = ['비밀번호: ', '토큰은 ', 'password is '];
const ENDINGS = ['"', "'", '`', ')', ']', '}', ':', ';', ',', '|', '\\', '」', '』'];
const PAIRS = ENDINGS.flatMap((first) => ENDINGS.map((second) => first + second));
const TRIPLES = PAIRS.flatMap((pair) => ENDINGS.map((third) => pair + third));
const FOLLOWING = ['', '\n다음 줄', ' 다음 글', '다음 글'];

function check(redact: (text: string) => string, names: string[], endings: string[], values = [VALUE]): { left: string[]; changed: string[]; unstable: string[] } {
  const [left, changed, unstable]: string[][] = [[], [], []];
  for (const name of names) {
    for (const ending of endings) {
      for (const following of FOLLOWING) {
        for (const value of values) {
          const text = name + value + ending + following;
          const output = redact(text);
          if (output.includes(value)) left!.push(text);
          if (!output.startsWith(`${name}[REDACTED:`) || !output.endsWith(following)) changed!.push(text);
          if (redact(output) !== output) unstable!.push(text);
        }
      }
    }
  }
  return { left: left!.slice(0, 10), changed: changed!.slice(0, 10), unstable: unstable!.slice(0, 10) };
}
const NOTHING = { left: [], changed: [], unstable: [] };

describe.each(PATHS)('값이 끝나는 자리: %s', (_path, redact) => {
  it('이어 적은 영문 이름은 남기고 두 값을 저마다 읽는다', () => {
    for (const name of ['비밀번호', '비밀 번호', '서비스 키', 'API 키']) {
      for (const [open, close] of [['(', ')/'], ['', '/'], ['"', ')'], ['"\\n', ')']]) {
        const text = `${name}: ${open}${VALUE}${close}password is ${OTHER}`;
        const output = redact(text);
        expect(output, text).not.toContain(VALUE);
        expect(output, text).not.toContain(OTHER);
        expect(output, text).toMatch(/password is \[REDACTED:PASSWORD\]$/);
        expect(redact(output)).toBe(output);
      }
    }
  });

  it('이름과 값을 셋 이어 적어도 저마다 읽는다', () => {
    const third = ['Hv8nRt3', 'KbXq'].join('');
    for (const first of ['비밀번호: ', '서비스 키: ', 'password is ']) {
      for (const last of ['API 키: ', 'Secret 키: ', 'password is ']) {
        for (const between of ['/', ')/', '\\n']) {
          const text = `${first}${VALUE}${between}password is ${OTHER}${between}${last}${third}`;
          for (const written of [text, JSON.stringify({ m: text, n: 1 })]) {
            const output = redact(written);
            for (const value of [VALUE, OTHER, third]) expect(output, written).not.toContain(value);
            expect(redact(output)).toBe(output);
          }
        }
      }
    }
    for (const between of ['passcode is (', 'password is ']) {
      expect(redact(`비밀번호: ${VALUE}/${between}password is ${OTHER}`)).not.toContain(OTHER);
    }
  });

  it('따옴표 안에 이름만 적은 칸도 JSON 으로 읽힌다', () => {
    for (const value of ['Secret키', 'API 키', '비밀번호', '토큰 값', '서비스키']) {
      const output = redact(JSON.stringify({ m: `pw="${value}"`, n: 1 }));
      expect(JSON.parse(output), output).toEqual({ m: 'pw="[REDACTED:PASSWORD]"', n: 1 });
      expect(redact(output)).toBe(output);
      const nested = redact(JSON.stringify({ m: JSON.stringify({ m: `token": "${value}${VALUE} 입니다`, n: 1 }), n: 1 }));
      expect(nested).not.toContain(VALUE);
      expect(() => { JSON.parse(nested); }, nested).not.toThrow();
    }
  });

  it('앞말이 붙은 영문 칸과 기호로 끝나는 값도 JSON 으로 읽힌다', () => {
    for (const field of ['pw=', 'db_password=', 'userPassword=', 'DATABASE_PASSWORD: ', 's3_password=']) {
      for (const value of ['서비스키', '비밀번호', '서비스키==', `비밀번호: ${VALUE}==`, `서비스 키 ${VALUE}`]) {
        const output = redact(JSON.stringify({ m: `${field}"${value}"`, n: 1 }));
        expect(JSON.parse(output), output).toEqual({ m: `${field}"[REDACTED:PASSWORD]"`, n: 1 });
      }
    }
  });

  it('값에 붙은 낱말은 뒤에 값이 이어질 때만 이름으로 읽는다', () => {
    for (const name of ['비밀번호: ', 'API 키: ', '토큰=']) {
      for (const word of ['api', 'API', 'secret', 'Secret']) {
        for (const next of [' 키를 바꾼다', ' 키는 바꾼다', ' 키 확인', ' 키']) {
          expect(redact(name + VALUE + word + next)).toMatch(/^[^[]+\[REDACTED:[A-Z_]+\] 키[가-힣 ]*$/);
        }
        const output = redact(`${name}${VALUE}${word} 키: ${OTHER}`);
        for (const value of [VALUE, OTHER]) expect(output).not.toContain(value);
      }
      for (const word of ['password', 'passcode', 'passphrase']) {
        for (const next of [' is old', ' is the old one', ' is 바꾼 뒤', ' is']) {
          expect(redact(`${name}${VALUE}!${word}${next}`)).toMatch(/^[^[]+\[REDACTED:[A-Z_]+\] is[a-z가-힣 ]*$/);
        }
      }
    }
  });

  it('영문 키 칸의 값이 이름이어도 여러 겹 JSON 으로 읽힌다', () => {
    const fields = [
      'secretKey', 'secret_key', 'accessKey', 'access_key', 'privateKey', 'encryptionKey', 'encryption_key', 'signingKey', 'masterKey',
      'awsSecretAccessKey', 'secretName', 'password2', 'api key',
    ];
    for (const field of fields) {
      for (const value of ['Secret 키', 'Secret키', '비밀 번호', '서비스 키', '시크릿 키', '토큰', `서비스 키 ${VALUE}`]) {
        let text = JSON.stringify({ [field]: value, n: 1 });
        for (const depth of [1, 2]) {
          text = JSON.stringify({ body: text });
          const output = redact(text);
          let inner: unknown = output;
          for (let level = 0; level < depth; level += 1) inner = (JSON.parse(String(inner)) as { body: string }).body;
          expect(JSON.parse(String(inner)), output).toEqual({ [field]: expect.stringMatching(/^\[REDACTED:[A-Z_]+\]$/) as unknown, n: 1 });
          expect(redact(output)).toBe(output);
        }
      }
    }
  });

  it('영문 칸에 이름과 값을 함께 적어도 앞뒤의 값을 저마다 읽는다', () => {
    const second = 'Qd7riverK2m';
    for (const first of [`Authorization: Bearer ${VALUE}`, `pw=${VALUE}'`, `secretKey=${VALUE}'`, `api key: ${VALUE}`]) {
      for (const field of ['bearer', 'secretKey', 'signing_key', 'password2', 'password']) {
        const output = redact(JSON.stringify({ m: `${first}&${field}="비밀번호: ${second}", 끝`, n: 1 }));
        expect(output).not.toContain(VALUE);
        expect(output).not.toContain(second);
        expect(JSON.parse(output), output).toMatchObject({ n: 1 });
      }
    }
  });

  it('값에 영문 칸을 이어 적어도 앞의 값을 읽는다', () => {
    for (const value of [VALUE, 'sunny!river7']) {
      for (const field of ['_token=', '/db_password=', '-pw=', '_DATABASE_PASSWORD=']) {
        for (const name of ['API 키는 ', '비밀번호: ', 'password is ']) {
          const output = redact(JSON.stringify({ m: `${name}${value}${field}"비번" 이다`, n: 1 }));
          expect(output, output).not.toContain(value);
          expect(() => { JSON.parse(output); }, output).not.toThrow();
        }
      }
    }
  });

  it('따옴표를 닫지 않은 칸 뒤의 이름과 값도 읽는다', () => {
    for (const field of ['pw=', 'token: ']) {
      for (const name of ['토큰 ', '비밀번호: ', '비밀번호 pw=\\"']) {
        for (const before of ['', '{"m":"', '{"m":"{\\"m\\":\\"']) {
          const text = `${before}${field}\\"${name}${VALUE}`;
          expect(redact(text), text).not.toContain(VALUE);
        }
      }
    }
  });

  it('알고리즘 이름으로 시작해도 번호를 이은 값은 읽는다', () => {
    for (const value of [['rsa', '14675', '14953'], ['sha1', '48213', '99120']]) {
      expect(redact(`API 키: ${value.join('-')}`)).toBe('API 키: [REDACTED:CREDENTIAL]');
      expect(redact(`암호 키: ${value.join('-')}`)).toBe('암호 키: [REDACTED:CREDENTIAL]');
    }
    expect(redact(`(비밀번호: <${['WINTER', '24'].join('_')}>)`)).toBe('(비밀번호: [REDACTED:PASSWORD])');
    expect(redact('비밀번호: {{DB_PW_1}}')).toBe('비밀번호: {{DB_PW_1}}');
  });

  it('이름과 구분의 종류가 달라도 같은 기준으로 읽는다', () => {
    expect(check(redact, NAMES, ENDINGS)).toEqual(NOTHING);
  });

  it('이름에 맞는 표식을 붙인다', () => {
    for (const [name, rule] of [
      ['비밀번호', 'PASSWORD'], ['비밀 번호', 'PASSWORD'], ['암호', 'PASSWORD'], ['토큰', 'TOKEN'], ['토큰 값', 'TOKEN'],
      ['암호 키', 'CREDENTIAL'], ['시크릿 키', 'CREDENTIAL'], ['서비스 키', 'CREDENTIAL'], ['Secret 키', 'CREDENTIAL'], ['API 키', 'CREDENTIAL'],
    ]) {
      expect(redact(`${name}: ${VALUE}`)).toBe(`${name}: [REDACTED:${rule}]`);
      expect(redact(`{"${name}": "${VALUE}"}`)).toBe(`{"${name}": "[REDACTED:${rule}]"}`);
    }
    expect(redact(`비밀번호: ${VALUE}, Secret 키: ${VALUE}`)).toBe('비밀번호: [REDACTED:PASSWORD], Secret 키: [REDACTED:CREDENTIAL]');
  });

  it.each(REPRESENTATIVE.map((_name, index) => index))('값의 끝을 같은 기준으로 읽는다 (%i)', (index) => {
    expect(check(redact, REPRESENTATIVE.slice(index, index + 1), [...PAIRS, ...TRIPLES])).toEqual(NOTHING);
  }, 30_000);

  it('값의 종류가 달라도 같은 기준으로 읽는다', () => {
    expect(check(redact, REPRESENTATIVE, [...ENDINGS, ...PAIRS], OTHER_VALUES)).toEqual(NOTHING);
  });

  it('여는 기호와 값 뒤의 글은 그대로 남긴다', () => {
    for (const [open, close] of [['"', '"'], ["'", "'"], ['`', '`'], ['「', '」'], ['『', '』'], ['“', '”'], ['‘', '’'], ['【', '】'], ['《', '》'], ['〈', '〉']]) {
      for (const rest of ['}', ': 1}', '], "next": 2', '|다음|', ' 다음 글', '\\n다음']) {
        expect(redact(`비밀번호: ${open}${VALUE}${close}${rest}`)).toBe(`비밀번호: ${open}[REDACTED:PASSWORD]${close}${rest}`);
      }
    }
  });

  it('글로 적은 JSON 은 다시 읽히고 다른 칸은 그대로다', () => {
    for (const depth of [1, 2]) {
      let text = JSON.stringify([{ memo: `비밀번호: ${VALUE}`, next: '다음' }, `토큰은 "${VALUE}"`, `메모\n암호: ${VALUE}\n끝`]);
      for (let index = 1; index < depth; index += 1) text = JSON.stringify({ body: text, n: index });
      const output = redact(text);
      expect(output).not.toContain(VALUE);
      let value: unknown = JSON.parse(output);
      for (let index = 1; index < depth; index += 1) value = JSON.parse((value as { body: string }).body);
      expect(value).toEqual([
        { memo: '비밀번호: [REDACTED:PASSWORD]', next: '다음' }, '토큰은 "[REDACTED:TOKEN]"', '메모\n암호: [REDACTED:PASSWORD]\n끝',
      ]);
    }
  });

  it('여러 겹으로 적은 JSON 도 다시 읽히고 결과가 같다', () => {
    for (const name of ['비밀번호:', '비밀번호는 ', 'API 키: ']) {
      for (const line of ['\n', '\r\n', '\t', '\n\n']) {
        for (const rest of ['" 입니다', '"입니다', '"로 바꿨다', `" 비번: ${VALUE}`, '"', '", 끝', '\n"입니다', '\n\n"끝', '.\nuser1', '."입니다', '\n next']) {
          let text = JSON.stringify({ memo: `${name}${line}${VALUE}${rest}` });
          for (let depth = 1; depth <= 4; depth += 1, text = JSON.stringify({ body: text })) {
            const output = redact(text);
            expect(() => { JSON.parse(output); }, text).not.toThrow();
            expect(output, text).not.toContain(VALUE);
            expect(redact(output), text).toBe(output);
          }
        }
      }
    }
  });

  it('이름과 값의 줄이 여럿인 JSON 도 다시 읽히고 결과가 같다', () => {
    for (const name of ['비밀번호: ', '암호: \n', 'API 키: ', 'password is ', '서비스 키는 ']) {
      for (const middle of ['', `\n${VALUE}`, '\r\n']) {
        for (const rest of ['"이고', '" 다음', `")비밀번호":["a`, `"로 바꿨다. 비번: ${VALUE}"`]) {
          const text = JSON.stringify({ memo: `${name}${VALUE}${middle}${rest}`, next: '다음' });
          const output = redact(text);
          expect(() => { JSON.parse(output); }, text).not.toThrow();
          expect(redact(output), text).toBe(output);
        }
      }
    }
  });

  it('값이라고 밝힌 서술어 앞의 값을 같은 기준으로 읽는다', () => {
    for (const value of [VALUE, ['My', 'Passw0', 'rd!7'].join(''), ['AB12', '!CD34'].join('')]) {
      for (const [open, close] of [['“', '”'], ['\\"', '\\"'], ['【', '】'], ['"', '"']]) {
        for (const after of ['입니다', '이에요', '예요', '이다.', '이고 다음', '이며 다음']) {
          expect(redact(`비밀번호는 ${open}${value}${close}${after}`)).toBe(`비밀번호는 ${open}[REDACTED:PASSWORD]${close}${after}`);
        }
      }
    }
  });

  it('뒤에 글이 이어지는 값도 같은 기준으로 읽는다', () => {
    for (const value of [VALUE, ['My', 'Passw0', 'rd!7'].join(''), ['Zx10', '-92', 'madeQ'].join(''), ['Qa-', 'Zx9', 'made'].join('')]) {
      expect(redact(`비밀번호는 “${value}” 로 바꿨다`)).toBe('비밀번호는 “[REDACTED:PASSWORD]” 로 바꿨다');
    }
  });

  it('다른 칸은 값에 넣지 않는다', () => {
    for (const rest of [
      '\\nnext"}', '\\nsrc/config.json"}', '\\r\\nREADME.md"}', '\\\\nid=kim12345"}', '\\t다음', '</p><p>다음</p>', '<br>next1"}',
      '](http://x.test)', ',file:a.json"}', ':a.json"}',
    ]) {
      const output = redact(`비밀번호: ${VALUE}${rest}`);
      expect(output).toBe(`비밀번호: [REDACTED:PASSWORD]${rest}`);
      expect(redact(output)).toBe(output);
    }
    expect(redact(`{"memo":"비밀번호: \\"${VALUE} 임시\\""}`)).toBe('{"memo":"비밀번호: \\"[REDACTED:PASSWORD] 임시\\""}');
    for (const [text, output] of [
      ['비밀번호: Abc12!kim@example.com/a.json', '비밀번호: Abc12![REDACTED:EMAIL]/a.json'],
      ['비밀번호: Zx9<b>madeup1"}', '비밀번호: [REDACTED:PASSWORD]"}'],
      ['비밀번호는 made!up9x" 값', '비밀번호는 [REDACTED:PASSWORD]" 값'],
      ['비밀번호는 gpt-4o-mini\\n끝', '비밀번호는 [REDACTED:PASSWORD]\\n끝'],
      ['비밀번호는 gpt-4o-mini"}', '비밀번호는 [REDACTED:PASSWORD]"}'],
    ]) expect(redact(text!)).toBe(output);
    expect(redact(`{"memo":"비밀번호:\\n${VALUE}"}`)).toBe('{"memo":"비밀번호:\\n[REDACTED:PASSWORD]"}');
    expect(redact('비밀번호: Zx9m<abQ7!x"}')).toBe('비밀번호: [REDACTED:PASSWORD]"}');
    expect(redact(`비밀번호: ${['made', 'upvalue'].join('')}"}, next`)).toBe('비밀번호: [REDACTED:PASSWORD]"}, next');
    expect(redact("비밀번호: kim@example.com,id:hong1234567'}")).toBe("비밀번호: [REDACTED:EMAIL],id:hong1234567'}");
  });

  it('줄의 끝을 같은 기준으로 읽는다', () => {
    for (const value of ['abc123!', '84726193', 'correcthorse']) {
      for (const next of ['다음 줄', 'next', '', '(끝)', '[끝]', '<b>끝', '🔑 끝']) {
        for (const line of ['\\n', '\\r\\n', '\\\\n']) {
          expect(redact(`{"memo":"비밀번호: ${value}${line}${next}"}`)).toBe(`{"memo":"비밀번호: [REDACTED:PASSWORD]${line}${next}"}`);
        }
      }
    }
    for (const quote of ['\\"', "'", '`', '」', '”', '\\")', '\\"}']) {
      expect(redact(`{"memo":"비밀번호: abc123!${quote}\\n끝"}`)).toMatch(/^\{"memo":"비밀번호: \[REDACTED:PASSWORD\].*\\n끝"\}$/);
    }
    expect(redact('{"memo":"비밀번호: \\"abc123!\\"\\n끝"}')).toBe('{"memo":"비밀번호: \\"[REDACTED:PASSWORD]\\"\\n끝"}');
    expect(redact('{"memo":"비밀번호: abc123! \\n끝"}')).toBe('{"memo":"비밀번호: [REDACTED:PASSWORD] \\n끝"}');
    expect(redact('{"memo":"비밀번호: correcthorse\\n- 끝"}')).toBe('{"memo":"비밀번호: [REDACTED:PASSWORD]\\n- 끝"}');
    for (const kept of ['{"memo":"비밀번호: %s\\n끝"}', '{"memo":"비밀번호: {}\\n끝"}']) expect(redact(kept)).toBe(kept);
    const output = redact('비밀번호: correcthorse.\\r\\n');
    expect(redact(output)).toBe(output);
    expect(redact('{"memo":"비밀번호: 필수\\n다음"}')).toBe('{"memo":"비밀번호: 필수\\n다음"}');
  });

  it('이미 가린 글도 값의 끝을 같은 기준으로 읽는다', () => {
    for (const mark of ['[REDACTED:PASSWORD#1]', '[REDACTED:TOKEN#3]', '[REDACTED:X#1]']) {
      for (const [name, end] of [['비밀번호: ', ''], ['비밀번호는 ', ' 입니다'], ['토큰: ', '']]) {
        for (const line of ['\\n', '\\t']) {
          for (const value of [VALUE, ...OTHER_VALUES, '84726193', 'ab!cdef']) {
            if (name === '토큰: ' && value.length < VALUE.length) continue;
            expect(redact(name + mark + line + value + end)).not.toContain(value);
          }
        }
      }
    }
  });

  it('괄호 안의 이름과 값을 나누고, 따옴표 앞이 아니면 값의 글자를 모두 읽는다', () => {
    for (const value of ['Zk4mQ9w', '20240101abcdefgh', VALUE]) {
      for (const text of [`(비밀번호: <${value}>)`, `비밀번호: {{${value}}}.`]) expect(redact(text), text).not.toContain(value);
    }
    expect(redact(`비밀번호: {{${VALUE}}}`)).toBe('비밀번호: [REDACTED:PASSWORD]');
    expect(redact(`비밀번호: ${VALUE}\\ 입니다`)).toBe('비밀번호: [REDACTED:PASSWORD] 입니다');
    expect(redact(`비밀번호: [REDACTED:PASSWORD#1]\\n${['EX', 'mQAZxeS'].join('-')}**`)).toBe('비밀번호: [REDACTED:PASSWORD]**');
  });

  it('기호로 끝나는 값 뒤에 다음 이름을 이어 적어도 이름마다 값을 읽는다', () => {
    for (const name of ['토큰', '토큰 값', '시크릿 키', 'Secret 키']) {
      for (const first of [`${VALUE}==`, `${VALUE}:`, 'ab=']) {
        for (const separator of ['|', ';', ',', '/', '(']) {
          for (const next of ['password is ', 'API 키는 ']) {
            const text = `${name}: ${first}${separator}${next}${OTHER}`;
            const redacted = redact(text);
            expect(redacted, text).not.toContain(OTHER);
            expect(redacted, text).not.toContain(VALUE);
            expect(redact(redacted), text).toBe(redacted);
          }
        }
      }
    }
  });

  it('겹쳐 적은 JSON 에서 이름을 따옴표로 이어 적어도 다시 읽힌다', () => {
    for (const name of ['토큰은 ', '비밀 번호=', '암호 키: ']) {
      const inner = JSON.stringify({ m: `${name}${VALUE}\\nab7}:"비밀 번호=${OTHER}`, n: 1 });
      for (const text of [inner, JSON.stringify({ m: inner, n: 1 })]) {
        const redacted = redact(text);
        expect(redacted, text).not.toContain(OTHER);
        expect(() => JSON.parse(redacted) as unknown, redacted).not.toThrow();
      }
    }
  });

  it('번호 없는 표식과 다음 줄의 글도 같은 기준으로 읽는다', () => {
    for (const name of ['비밀번호: ', '암호  \'', '비번 ']) {
      for (const line of ['\\n', '\\r\\n', '\\t']) {
        const output = redact(`${name}[REDACTED:PASSWORD]${line}qq5 이다`);
        expect(output).toBe(`${name}[REDACTED:PASSWORD] 이다`);
        expect(redact(output)).toBe(output);
      }
    }
    for (const kept of ['비밀번호: [REDACTED:PASSWORD]\\n', '비밀번호: [REDACTED:PASSWORD#1]\\nid=', '비밀번호: [REDACTED:EMAIL]\\n다음']) expect(redact(kept)).toBe(kept);
  });

  it('다른 규칙이 먼저 가린 값의 이름표는 바꾸지 않는다', () => {
    const github = `gh${'p_'}${'aB3dE6'.repeat(6)}`;
    for (const [value, mark] of [[github, 'TOKEN'], ['kim@example.com', 'EMAIL'], [['010', '2468', '1357'].join('-'), 'PHONE']]) {
      expect(redact(`비밀번호: ${value}'}`)).toBe(`비밀번호: [REDACTED:${mark}]'}`);
    }
    for (const kept of ["비밀번호: [REDACTED:TOKEN]'}", "비번 = [REDACTED:EMAIL].'다음", '암호는 "[REDACTED:EMAIL]" 이후', 'password is [REDACTED:API_KEY]"}']) {
      expect(redact(kept)).toBe(kept);
    }
  });

  it('이미 가리던 글의 결과는 그대로다', () => {
    for (const [text, output] of [
      [`토큰: ${VALUE}/비번 ${VALUE}`, '토큰: [REDACTED:TOKEN]/비번 [REDACTED:PASSWORD]'],
      [`비밀번호: ${VALUE}`, '비밀번호: [REDACTED:PASSWORD]'],
      [`비밀번호는 ${VALUE}입니다.`, '비밀번호는 [REDACTED:PASSWORD]입니다.'],
      [`비밀번호: ${VALUE} (임시)`, '비밀번호: [REDACTED:PASSWORD] (임시)'],
      [`(암호: ${VALUE}).`, '(암호: [REDACTED:PASSWORD]).'],
      [`password is ${VALUE}, next`, 'password is [REDACTED:PASSWORD], next'],
    ]) {
      expect(redact(text!)).toBe(output);
    }
  });

  it('두 번 가린 결과가 같다', () => {
    for (const next of ['next1', '다음', 'next1"}', '\\n끝', '비번": "값', '1API 키 `값']) {
      for (const name of ['API키는 ', '암호=']) {
        const output = redact(`${name}${VALUE}\\n${next}`);
        expect(output).not.toContain(VALUE);
        expect(redact(output)).toBe(output);
      }
    }
    for (const text of [`비밀번호는 ${VALUE}\\nlogin1,토큰: abc`, '비밀번호: [REDACTED:PASSWORD#1], 비번: [REDACTED:PASSWORD#2]"}', 'password is [REDACTED:PASSWORD#1], next']) {
      const output = redact(text);
      expect(output).not.toContain(VALUE);
      expect(redact(output)).toBe(output);
    }
    for (const kept of ['password is [REDACTED:PASSWORD#1]', '비밀번호는 [REDACTED:PASSWORD#1]', '비밀번호는 \\n[REDACTED:PASSWORD#1]']) expect(redact(kept)).toBe(kept);
    expect(redact('암호=[REDACTED:PASSWORD]\\n비번": "값')).toBe('암호=[REDACTED:PASSWORD]\\n비번": "값');
  });

  it('이름이 여럿인 글도 값의 끝을 같은 기준으로 읽는다', () => {
    for (const text of [`비밀번호: fooAPI키: ${VALUE}`, `비밀번호 (API키: ${VALUE})`, `비밀번호: ${VALUE}'토큰: ${VALUE}'}`, `암호 a.b=c1&d:|API 키 = ${VALUE}`]) {
      const output = redact(text);
      expect(output).not.toContain(VALUE);
      expect(redact(output)).toBe(output);
    }
  });

  it.each([
    // 코드의 변수와 참조
    '`비밀번호: ${password}`, next',
    "'비밀번호: ${DB_PASSWORD}')",
    '`토큰은 ${token.value}`)}',
    '`비밀번호: ${readPassword()}`)}',
    '{ 비밀번호: string }',
    '"{비밀번호: string}")}',
    "비밀번호: process.env.DB_PASSWORD'}",
    "'비밀번호: <your-password>')}",
    'password is "$DB_PASSWORD"}',
    // 채워 넣을 자리
    '(비밀번호: <PASSWORD>)',
    '**비밀번호: <your-password>**',
    '비밀번호: <PASSWORD>.',
    '비밀번호=<password>;',
    '비밀번호: {{API_KEY}})',
    '(시크릿 키: <SECRET_KEY>)',
    '비밀번호: {{API_KEY_2}})',
    '비밀번호: {{db_password_1}}',
    '(비밀번호: <DB_PASSWORD_1>)',
    '비밀번호: {{DB_PASSWORD_V2}}',
    '(API 키: <API_KEY_V2>)',
    // 번호로 가리키는 참조와 알고리즘
    '토큰: tokens[0].value',
    '비밀번호: users[10].name',
    '토큰 값 = tokens[0].value',
    '암호 키: aes-256-gcm',
    '암호 키: rsa-2048',
    '암호키: sha512/256',
    '암호 키는 hmac-sha256 입니다',
    // 이름이 든 설명
    '토큰 값이 바뀌었다',
    '토큰 값: 1200',
    '최대 토큰 값: 131072',
    '토큰 값은 128000 까지',
    '비밀 번호는 8자 이상이다',
    '비밀 번호: ${password}',
    '암호 키를 새로 만든다',
    '암호 키는 "aes-256-gcm" 에 쓴다',
    '시크릿 키 이름은 DB_SECRET_KEY 이다',
    '서비스 키워드: search-v2-index',
    '서비스 키: process.env.SERVICE_KEY',
    'Secret 키는 docs/keys.md 에서 찾는다',
    // 상태와 정책을 적은 글
    '"비밀번호: 필수"}',
    '"비밀번호는 8자 이상"}',
    '비밀번호는 "8자 이상"으로 정한다',
    '비밀번호 [A-Za-z0-9]{8,} 형식을 쓴다',
    '비밀번호: ^[A-Za-z0-9]{8,}개',
    '비밀번호는 `bcrypt12` 방식이다',
    '비밀번호는 "sha256-hashed" 값이다',
    '비밀번호 "reset" 링크를 보낸다',
    '토큰은 "JWT" 형식이다',
    '토큰(OAuth2.0) 발급',
    '서버의 토큰 secret(32자 이상)을 확인한다',
    '암호 문구 passphrase1(8자 이상)',
    '토큰 "access_token" 칸을 읽는다',
    '암호는 "AES256" 방식',
    '"password is required"}',
    'password is "sha256-hashed" before storing',
    '{"memo":"비밀번호: ok\\nid=3"}',
    '{"memo":"비밀번호: %s\\nnext"}',
    '{"memo":"비밀번호:\\n${password}"}',
    '{"memo":"비밀번호:\\nhttps://example.test/a"}',
    '{"memo":"비밀번호: \'\'\\nusername"}',
    '{"memo":"비밀번호: ***\\nhost:db"}',
    '{"memo":"**비밀번호:**\\nhost:db"}',
    '토큰은 `cl100k_base` 인코더로 센다',
    '비밀번호는 `UserServiceV2.reset()` 에서 바꾼다',
    '비밀번호는 "a-zA-Z0-9" 만 쓴다',
    '비밀번호는 "a-zA-Z2" 만 쓴다',
    '비밀번호는 "A-Zx0-9" 만 쓴다',
    '토큰은 "!isTokenV2" 일 때 받는다',
    '비밀번호는 "password1!==Password2" 비교에 쓴다',
    '토큰은 "session!.accessToken2" 칸이다',
    '토큰은 "@scope/token@^2.1.0" 묶음이다',
    '토큰은 [cl100k_base](docs/x.md)로 센다',
    '비밀번호는 "user2024:src/a.ts" 에서 읽는다',
    '토큰은 "src/auth.ts#L12-L30" 에서 만든다',
    '토큰은 “cl100k_base”이다음 글',
    '토큰은 `cl100k_base`(인코더)로 센다',
    '비밀번호는 `users_v2.password_hash` 칸에 둔다',
    '비밀번호는 `length>=8` 이어야 한다',
    '비밀번호는 `hash(Password1)` 결과다',
    '토큰은 "2024-01-01T00:00:00Z" 까지 쓴다',
    // 경로, 주소, 파일
    '토큰은 `src/auth/Login2.ts:120` 에서 만든다',
    '토큰은 "src/auth.ts#L12" 에서 만든다',
    '"비밀번호: docs/security/login"}',
    '"비밀번호는 /etc/app/password"}',
    '"비밀번호: https://example.test/reset"}',
    '비밀번호: C:\\new\\temp1"}',
    '비밀번호: D:\\docs1\\new"}',
    '비밀번호: /etc/app1/new,a.json"}',
    '비밀번호: https://x.test/a1,b.json"}',
    '비밀번호는 "config.json" 에서 읽는다',
    '비밀번호는 `DB_PASSWORD` 에서 읽는다',
  ])('비밀이 아닌 글은 그대로 둔다: %s', (text) => {
    expect(redact(text)).toBe(text);
  });
});
