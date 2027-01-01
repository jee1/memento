import { describe, expect, it } from 'vitest';
import { redactOutboundStructured, redactOutboundText } from './outbound-patterns.js';
import { redactTogether } from './redact-together.js';
import { redactStructured, redactText } from './text-redaction.js';

/** 한글 이름의 칸을 글과 객체에서 같은 기준으로 읽는지 본다. 값은 모두 지어낸 것이다. */
const VALUE = ['Zx9', 'made', 'upQ7'].join('');
const OTHER = ['Ab8', 'other', 'Kq5'].join('');
const VALUES = [VALUE, ['made', '-up_', 'Pw!8'].join(''), ['k3#', 'Made', 'Up$2'].join(''), ['let', 'me', 'in'].join(''), `${VALUE} (임시)`, `${VALUE}(임시)`, `${VALUE}|token`, `${VALUE} a@b.test`, ['MyPass', '!word a@b.test'].join(''), ['password', '1234'].join(''), '48201937'];
const NAMES = [
  '비밀번호', '비번', '패스워드', '암호', '토큰', '시크릿', 'API 키', 'API키', '인증 키', '접속 키', '비밀 키', '액세스 키', '보안 키',
  'DB 비밀번호', '관리자_비번', '비밀번호2',
  '비밀 번호', 'Secret 키', '토큰 값', '시크릿 키', '클라이언트 시크릿 키', '암호 키', '암호키', '서비스 키',
];
const PATHS: Array<[string, (text: string) => string]> = [['저장하는 글', redactText], ['보내는 글', redactOutboundText]];
const OBJECT_PATHS: Array<[string, (value: unknown) => unknown]> = [
  ['저장하는 객체', (value) => redactStructured(value)],
  ['보내는 객체', (value) => redactOutboundStructured(value)],
];

/** 객체를 겹 수만큼 글로 적는다. */
const nest = (value: unknown, depth: number): string => {
  let text = JSON.stringify(value);
  for (let level = 0; level < depth; level += 1) text = JSON.stringify({ body: text });
  return text;
};
/** 겹 수만큼 적은 글을 다시 객체로 읽는다. */
const unnest = (text: string, depth: number): unknown => {
  let value = JSON.parse(text) as unknown;
  for (let level = 0; level < depth; level += 1) value = JSON.parse((value as { body: string }).body) as unknown;
  return value;
};
const MARKED = expect.stringMatching(/^\[REDACTED:(?:PASSWORD|TOKEN|CREDENTIAL)\]$/) as string;

describe.each(PATHS)('한글 이름의 칸: %s', (_path, redact) => {
  it.each([0, 1, 2, 3])('글로 적은 JSON 을 읽고 결과도 JSON 으로 읽힌다 (%i겹)', (depth) => {
    for (const name of NAMES) {
      for (const value of VALUES) {
        const output = redact(nest({ id: 'a', [name]: value, next: '다음' }, depth));
        expect(unnest(output, depth), `${name} ${value}`).toEqual({ id: 'a', [name]: MARKED, next: '다음' });
        expect(redact(output)).toBe(output);
      }
    }
  });

  it.each([0, 1, 2])('숫자와 배열도 읽고 결과도 JSON 으로 읽힌다 (%i겹)', (depth) => {
    for (const name of NAMES) {
      const output = redact(nest({ [name]: 48201937, list: [{ [name]: [VALUE, OTHER, 48201937] }], count: 3 }, depth));
      expect(unnest(output, depth), name).toEqual({ [name]: MARKED, list: [{ [name]: [MARKED, MARKED, MARKED] }], count: 3 });
      expect(redact(output)).toBe(output);
    }
  });

  it('따옴표와 구분의 종류가 달라도 같은 기준으로 읽는다', () => {
    for (const name of NAMES) {
      for (const [open, close] of [["'", "'"], ['"', '"'], ['""', '""'], ["\\'", "\\'"], ['\\"', '\\"']] as const) {
        for (const separator of [':', ': ', ' : ', ' => ', '=', ' = ', ' := ', ':\n  ']) {
          for (const after of ['', ', next: 1}', '}', ';', `, ${open}b${close}: 1}`]) {
            const head = `{${open}${name}${close}${separator}${open}`;
            const output = redact(`${head}${VALUE}${close}${after}`);
            expect(output, head).toMatch(/\[REDACTED:/);
            expect(output, head).not.toContain(VALUE);
            expect(output.startsWith(head) && output.endsWith(`${close}${after}`), output).toBe(true);
            expect(redact(output)).toBe(output);
          }
        }
      }
    }
  });

  it('값 안의 따옴표와 역슬래시를 넘어 값의 끝까지 읽는다', () => {
    for (const value of [`Zx9"${VALUE}`, `Zx9\\${VALUE}`, `${VALUE}\\`, `${VALUE}"`, `Zx9'${VALUE}`, `Zx9\n${VALUE}`]) {
      for (const depth of [0, 1, 2]) {
        const output = redact(nest({ 비밀번호: value, next: '다음' }, depth));
        expect(unnest(output, depth), value).toEqual({ 비밀번호: MARKED, next: '다음' });
      }
    }
  });

  it('바깥 글이 먼저 끝나면 거기까지 읽는다', () => {
    for (const depth of [0, 1, 2]) {
      const written = { log: `{'비밀번호': '${VALUE}`, memo: "it's fine", items: [1, 2] };
      expect(unnest(redact(nest(written, depth)), depth)).toEqual({ ...written, log: "{'비밀번호': '[REDACTED:PASSWORD]" });
    }
    for (const written of [`["{'비밀번호': '${VALUE}",-3,"it's"]`, `{\n${' '.repeat(28)}"log": "{'비밀번호': '${VALUE}",\n${' '.repeat(28)}"memo": "it's"\n}`]) {
      for (const text of [written, JSON.stringify({ body: written })]) expect(redact(text)).toBe(text.replace(VALUE, '[REDACTED:PASSWORD]'));
    }
    for (const [name, value, rest] of [
      ['비밀번호', VALUE, `"},"tail":"upQ7', 'n': 1}"}`], ['비밀번호', VALUE, '","memo":"users\', x","n":1}'],
      ['비밀번호', '7391048265', '","담당":"users\', x"}'], ['토큰', 'a1b2-c3d4', '","담당":"users\', x"}'],
    ] as const) {
      const output = redact(`{"log":"{'${name}': '${value}${rest}`);
      expect(output).toMatch(/^\{"log":"\{'[^']+': '\[REDACTED:(?:PASSWORD|TOKEN)\]"/);
      expect(output.endsWith(rest)).toBe(true);
      expect(redact(output)).toBe(output);
    }
    expect(redact(`{"log":"{'토큰': 'a1b2-c3d4","토큰":"users', x"}`)).toBe(`{"log":"{'토큰': '[REDACTED:TOKEN]","토큰":"[REDACTED:TOKEN]"}`);
  });

  it('겹 JSON 의 글이 먼저 끝나면 바깥 칸은 그대로 읽힌다', () => {
    for (const depth of [1, 2, 3]) {
      for (const inner of [`"비밀번호":"${VALUE}\\`, `"비밀번호":["${VALUE}\\`, `"비밀번호":["${OTHER}","${VALUE}\\`]) {
        let text = inner;
        for (let level = 0; level < depth; level += 1) text = JSON.stringify({ body: text, next: '다음' });
        const output = redact(text);
        expect(output).not.toMatch(new RegExp(`${VALUE}|${OTHER}`));
        expect(JSON.parse(output), text).toEqual({ body: expect.stringContaining('[REDACTED:PASSWORD]') as string, next: '다음' });
        expect(redact(output)).toBe(output);
      }
    }
  });

  it('코드의 낱말이 없는 글과 숫자가 섞인 글은 이름으로 읽지 않는다', () => {
    for (const value of ['correct-horse', 'correct_horse_battery', 'correct-horse7', 'token_aB3dE6', 'Secret_Pass!', 'auth.Zk4mQ9(1)', 'Zk4mQ9.ts:42', 'Hunter(22)', '#Zk4mQ9-input', '--Zk4mQ9',
      'trust_no_user', ['key', 'zbkeokdswqtwubqs'].join('_'), 'user.qwkzjxvbnmpl', 'letmein()', 'fluffy.cat()', 'zqkwjxvbnm()', 'Zk4mQ9wLp2x/a.ts:1', 'notes.txt:1985']) {
      for (const name of ['비밀번호', '토큰 값', '암호 키']) expect(redact(JSON.stringify({ [name]: value })), value).toMatch(/^\{"[^"]+":"\[REDACTED:[A-Z]+\]"\}$/);
    }
  });

  it('같은 줄에서 닫힌 작은따옴표 값은 끝까지 읽는다', () => {
    for (const value of [`Zx9mad","${VALUE}`, `Zx9",1${VALUE}`, `pw"}]"${VALUE}`]) {
      expect(redact(`{'비밀번호': '${value}', 'next': 1}`)).toBe("{'비밀번호': '[REDACTED:PASSWORD]', 'next': 1}");
    }
  });

  it('깊이가 다른 배열과 여러 줄 배열을 읽고 배열이 끝나면 멈춘다', () => {
    const list = { 비밀번호: [[VALUE], OTHER, [[OTHER], VALUE]], next: ['model-a1b2x9'] };
    for (const text of [JSON.stringify(list, null, 2), JSON.stringify(list)]) {
      for (const written of [text, JSON.stringify({ body: text })]) {
        const output = redact(written);
        expect(output).not.toMatch(new RegExp(`${VALUE}|${OTHER}`));
        expect(output).toContain('model-a1b2x9');
        expect(() => { JSON.parse(output); }).not.toThrow();
      }
    }
    expect(redact(`"비밀번호": ["${VALUE}"], ["model-a1b2x9"]`)).toBe('"비밀번호": ["[REDACTED:PASSWORD]"], ["model-a1b2x9"]');
    const bare = redact(`"비밀번호": [${VALUE}, ${OTHER}]`);
    expect(bare).toBe('"비밀번호": [[REDACTED:PASSWORD], [REDACTED:PASSWORD]]');
    for (const text of [bare, redact(`"비밀번호": [${VALUE} "${OTHER}"]`), redact(`"비밀번호" = [${VALUE}"}${OTHER},`)]) expect(redact(text)).toBe(text);
    expect(redact(`"비밀번호": [[REDACTED:PASSWORD#2], "${VALUE}"]`)).toBe('"비밀번호": [[REDACTED:PASSWORD#2], "[REDACTED:PASSWORD]"]');
  });

  it('겹친 배열, 지수로 적은 수, 백틱으로 싼 값, 넓은 빈칸을 읽는다', () => {
    expect(JSON.parse(redact(`{"비밀번호": [["${VALUE}", "${OTHER}"], ["${VALUE}"]], "next": ["model-a1b2", "x"]}`)))
      .toEqual({ 비밀번호: [[MARKED, MARKED], [MARKED]], next: ['model-a1b2', 'x'] });
    expect(JSON.parse(redact('{"비밀번호": 1.2345678e+10}'))).toEqual({ 비밀번호: MARKED });
    for (const value of [VALUE, 'hunter2', ['password', '1234'].join(''), '48201937']) {
      expect(redact(`"비밀번호": \`${value}\``)).toBe('"비밀번호": `[REDACTED:PASSWORD]`');
    }
    expect(redact(`"비밀번호": [\`${VALUE}\`, \`${OTHER}\`]`)).toBe('"비밀번호": [`[REDACTED:PASSWORD]`, `[REDACTED:PASSWORD]`]');
    for (const text of ['"비밀번호": `Password`', '"비밀번호": `${password}`', '"비밀번호": `user_password`']) expect(redact(text)).toBe(text);
    expect(redact(`"비밀번호"  ${' '.repeat(12)}: ${' '.repeat(12)}"${VALUE}"`)).not.toContain(VALUE);
  });

  it('이미 가린 표식은 그대로 둔다', () => {
    for (const text of ['"비밀번호" = [REDACTED:PASSWORD#2]', '{"비밀번호": ["[REDACTED:PASSWORD#1]", "[REDACTED:PASSWORD#2]"]}', '{"비밀번호": "문의 [REDACTED:EMAIL]"}']) {
      expect(redact(text)).toBe(text);
    }
  });

  it('길이에 비례하는 시간에 읽는다', () => {
    for (const unit of [`"비밀번호":["${VALUE}\n,`, '"비밀번호":["a\n,', '"비밀번호":[1,', `'비밀번호':'","`, '[', '[REDACTED:PASSWORD],', '"비밀번호":[[REDACTED:PASSWORD],', '"비밀번호":`a`,', '" ', '\\n']) {
      const started = performance.now();
      redact(`"비밀번호":[${unit.repeat(Math.ceil(200_000 / unit.length))}`);
      expect(performance.now() - started, unit).toBeLessThan(4_000);
    }
  }, 30_000);

  it('칸이 여럿이면 저마다 읽는다', () => {
    const output = redact(JSON.stringify({ 비밀번호: VALUE, 토큰: OTHER, password: VALUE, memo: `비번: ${OTHER}` }));
    expect(JSON.parse(output)).toEqual({ 비밀번호: '[REDACTED:PASSWORD]', 토큰: '[REDACTED:TOKEN]', password: '[REDACTED:PASSWORD]', memo: '비번: [REDACTED:PASSWORD]' });
  });

  it.each([
    // 화면 문구 번역
    ...['Password', 'Passwort', 'Mot de passe', 'パスワード', '密码', 'Contraseña', 'Enter your password', 'Confirm Password', 'API Key', 'Access token']
      .flatMap((label) => [`{"비밀번호": "${label}"}`, `{'토큰': '${label}'}`]),
    // 규칙 설명과 상태
    '{"비밀번호": "8자 이상"}', '{"비밀번호": "영문, 숫자 포함 8~20자"}', '{"비밀번호": "필수"}', '{"비밀번호": "Must be at least 8 characters"}',
    '{"토큰": "만료됨"}', '{"토큰": "expired"}', '{"암호": "aes-256-gcm"}', '{"암호": "bcrypt"}', '{"비밀번호": ""}', '{"비밀번호": "****"}',
    // 참조와 변수
    '{"비밀번호": "${DB_PASSWORD}"}', '{"비밀번호": "<your-password>"}', '{"비밀번호": "{{password}}"}', '{"비밀번호": process.env.DB_PASSWORD}',
    '{"비밀번호": userInput}', '{"비밀번호": form.password1}', '{"비밀번호": hashPassword1(input)}', '{"비밀번호": "DB_PASSWORD"}', '{"토큰": "accessToken"}',
    '{"비밀번호": "https://example.test/reset"}', '{"비밀번호": "/etc/app/password"}',
    // 코드의 이름, 파일의 줄, 호출, 형식
    ...['password_hash', 'users.password_hash', 'form.errors.password_required', 'PasswordInput', '#password-input', '--password-stdin', 'src/auth/password.ts:42', 'password.ts:42:7', 'docs/keys.md:10', 'README.md:10', 'src/main.go:42', 'getToken()', 'jwt.sign()', 'bcrypt.hash()', 'password_reset_email',
      'z.string().min(8)', 'crypto.randomBytes(32)', 'generateToken()', 'string | undefined', 'string[] | null']
      .flatMap((code) => [`{"비밀번호": "${code}"}`, `{'토큰 값': '${code}'}`]),
    // 새 이름의 문구와 설명
    '{"비밀 번호": "Password"}', '{"비밀 번호": "8자 이상"}', '{"비밀 번호": "${DB_PASSWORD}"}', '{"시크릿 키": "Secret key"}', '{"시크릿 키": "SECRET_KEY"}',
    '{"암호 키": "aes-256-gcm"}', '{"서비스 키": "Service key"}', '{"서비스 키": "<service-key>"}', '{"Secret 키": "https://example.test/keys"}',
    '{"토큰 값": "Access token"}', '{"토큰 값": 1200}', '{"토큰 값": 128000}', '{"최대 토큰 값": 1048576}', '{"토큰 값": "128k"}',
    // 참과 거짓, 개수
    '{"비밀번호": true}', '{"비밀번호": false}', '{"비밀번호": null}', '{"비밀번호": "true"}', '{"비밀번호": 3}', '{"토큰": 1200}', '{"최대 토큰": 200000}',
    '{"입력 토큰": 1048576}', '{"토큰 수": 1048576}', '{"토큰": 128000}', '{"토큰": "128,000"}', '{"토큰": "128k"}', '{"추론 토큰": 1048576}', '{"일일 토큰": 512345}',
    // 이름이 다른 칸
    '{"암호화": "Zx9madeupQ7"}', '{"토큰화": "Zx9madeupQ7"}', '{"비밀번호 정책": "docs/policy-v2.md"}',
  ])('비밀이 아닌 칸은 그대로 둔다: %s', (text) => {
    expect(redact(text)).toBe(text);
  });
});

describe('한글 이름의 칸: 함께 보내는 글', () => {
  const texts = ['{"담당": "a@b.test", "비밀번호": 48201937}', '{"담당": "c@d.test", "비밀번호": 48201938}', '{"비밀번호": [48201937, "x"]}'];

  it('숫자 칸에도 번호를 붙이고 되돌리면 받은 글이다', () => {
    const { texts: sent, restore, spans } = redactTogether(texts);
    expect(sent).toEqual([
      '{"담당": "[REDACTED:EMAIL#1]", "비밀번호": "[REDACTED:PASSWORD#1]"}',
      '{"담당": "[REDACTED:EMAIL#2]", "비밀번호": "[REDACTED:PASSWORD#2]"}',
      '{"비밀번호": ["[REDACTED:PASSWORD#1]", "x"]}',
    ]);
    expect(sent.map(restore)).toEqual(texts);
    sent.forEach((text, i) => {
      for (const { start, end, marker } of spans(text)) {
        expect(restore(marker)).toBe(texts[i]!.slice(start, end));
      }
    });
  });

  it('따옴표로 싼 같은 숫자가 함께 있으면 따옴표를 남긴다', () => {
    const { texts: sent, restore } = redactTogether(['{"비밀번호": "48201937"}', '{"비밀번호": 48201937}']);
    expect(sent[0]).toBe(sent[1]);
    expect(restore(sent[0]!)).toBe('{"비밀번호": "48201937"}');
  });
});

describe.each(OBJECT_PATHS)('한글 이름의 칸: %s', (_path, redact) => {
  it('글, 숫자, 배열, 안쪽 칸을 읽고 다시 읽어도 같다', () => {
    for (const name of NAMES) {
      for (const value of [...VALUES, 48201937]) {
        const output = redact({ a: { [name]: value }, list: [{ [name]: [value, value] }], inner: { [name]: { 값: value, 설명: '운영' } } });
        expect(output, name).toEqual({ a: { [name]: MARKED }, list: [{ [name]: [MARKED, MARKED] }], inner: { [name]: { 값: MARKED, 설명: '운영' } } });
        expect(redact(output)).toEqual(output);
      }
    }
  });

  it('비밀이 아닌 칸은 그대로 둔다', () => {
    const value = {
      labels: { 비밀번호: 'Password', 토큰: 'Access token', 암호: 'パスワード' },
      rules: { 비밀번호: '8자 이상', 암호: 'aes-256-gcm', 토큰: '만료됨' },
      flags: { 비밀번호: true, 토큰: null, 시크릿: false },
      counts: { 토큰: 1200, '최대 토큰': 200000, 비밀번호: 3, '토큰 수': 1048576 },
      references: { 비밀번호: '${DB_PASSWORD}', 토큰: '<your-token>', '비밀 키': 'DB_SECRET_KEY' },
      usage: { 토큰: { input: 1048576, model: 'example-model' } },
    };
    expect(redact(value)).toEqual(value);
  });
});
