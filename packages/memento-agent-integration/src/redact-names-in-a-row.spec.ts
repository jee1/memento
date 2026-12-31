import { describe, expect, it } from 'vitest';

import { applyRanges } from './assigned-ranges.js';
import { maskedRanges } from './masked-ranges.js';
import { splitBeforeNames } from './next-names.js';
import { numberEnds, type ReplaceNumbers } from './number-patterns.js';
import { redactOutboundStructured, redactOutboundText } from './outbound-patterns.js';
import { redactTogether } from './redact-together.js';
import { plainMark, redactOnce, redactStructured, redactText, redactWith } from './text-redaction.js';

/**
 * 이름과 값을 구분 기호로 이어 적은 글. 앞의 이름, 앞의 값, 구분, 뒤의 이름, 뒤의 값을 모두 엮는다.
 * 값은 모두 지어낸 것이고, 저장소의 비밀 값 검사에 걸리지 않게 이어 붙여 만든다.
 */
const PATHS: Array<[string, (text: string) => string]> = [
  ['저장하는 글', redactText],
  ['보내는 글', redactOutboundText],
  ['저장하는 구조', (text) => JSON.stringify(redactStructured({ note: [text] }))],
  ['보내는 구조', (text) => JSON.stringify(redactOutboundStructured({ note: [text] }))],
];
const LAST = ['Zq8', 'Wm3Rt'].join('');
const RESIDENT = ['900101', '1234567'].join(' ');
const MIXED = ['Kx7mQ2', 'vLp9'].join('');
const LETTERS = ['correct', 'horse'].join('');
const SNAKE = ['hunter', 'two'].join('_');
const DIGITS = ['4821', '9930'].join('');
const DOTTED = ['Kx7m', 'Q2vL'].join('.');
const FLAGS = ['--token ', '--api-key ', '--secret ', '--client-secret '];
const LEADING: Array<[name: string, values: string[]]> = [
  ...FLAGS.map((flag): [string, string[]] => [`run ${flag}`, [MIXED]]),
  ['run --password ', [MIXED, LETTERS, SNAKE]],
  ...['curl -u 1000:', 'curl --user svc:'].map((name): [string, string[]] => [name, [MIXED, DIGITS, SNAKE]]),
  ...['비밀번호는 ', '토큰: ', '암호=', 'password is '].map((name): [string, string[]] => [name, [MIXED]]),
  ...['password: ', 'DB_PASSWORD=', 'token='].map((name): [string, string[]] => [name, [MIXED, DOTTED]]),
];
const MARKS = [',', ';', '|', '/', '.', ')./', '),', '<br>', '+'];
const FOLLOWING = [
  '비번: ', '토큰은 ', 'API 키=', 'password is ', '--db2-password ', '--oauth2-token ', '--s3-secret-key ', '--password ', 'curl -u svc:',
];
const FIELDS = ['password: ', 'token: ', 'api_key=', 'pwd=', 'authorization: '];

const NAMES = ['password: ', 'token=', '비밀번호: '];
/** 토막 사이에 구분을 차례로 넣는다. */
const written = (parts: string[], ...between: string[]): string => parts.map((part, at) => part + (between[at] ?? '')).join('');
const [MOBILE, LOCAL, SHORT, ABROAD] = [['010', '2468', '1357'], ['031', '2468', '1357'], ['(02)', '524', '6366'], ['+82', '10', '2468', '1357']] as const;
/** 구조를 적은 글에서도 줄바꿈을 글자 그대로 견준다. */
const lines = (masked: string): string => masked.replaceAll('\\n', '\n');
const twoDigits = Array.from({ length: 100 }, (_, number) => String(number).padStart(2, '0'));

function* composed(following: string[]): Generator<{ text: string; first: string }> {
  for (const [name, values] of LEADING) {
    for (const first of values) {
      for (const mark of MARKS) {
        for (const next of following) yield { first, text: name + first + mark + next + LAST };
      }
    }
  }
}

describe.each(PATHS)('이름과 값을 이어 적은 %s', (_path, redact) => {
  it('앞의 값과 뒤의 값이 모두 남지 않는다', () => {
    const left = [...composed(FOLLOWING)].filter(({ text, first }) => [first, LAST].some((value) => redact(text).includes(value)));
    expect(left).toEqual([]);
  });

  it('뒤에 영문 칸 이름을 적어도 두 값이 남지 않는다', () => {
    const marks = MARKS.filter((mark) => !['.', '<br>', '+'].includes(mark));
    const left = [...composed(FIELDS)].filter(({ text, first }) =>
      marks.some((mark) => text.includes(first + mark)) && [first, LAST].some((value) => redact(text).includes(value)));
    expect(left).toEqual([]);
  });

  it('따옴표로 닫고 여는 구분에서도 두 값이 남지 않는다', () => {
    for (const name of ['비밀번호는 ', '토큰: ', '암호=', 'password: ']) {
      for (const next of FOLLOWING) expect(redact(`${name}${MIXED}"),"${next}${LAST}`)).not.toMatch(new RegExp(`${MIXED}|${LAST}`));
    }
  });

  it('값의 가운데에 이름처럼 읽히는 글이 있어도 값이 남지 않는다', () => {
    const jwt = ['eyJabcdefgh12', 'abcdefgh12', 'abcdefgh12'].join('.');
    for (const [text, values] of [
      [`${jwt}_pass: x1`, [jwt]],
      [`password: ${DOTTED}_db_pass: x1`, ['Q2vL']],
      [`'token=',${MIXED}_DB_PASS: x`, [MIXED]],
      [`비밀번호는 ${LETTERS}!--token `, [LETTERS]],
      [`token: ${MIXED}]--password --password "${LAST})토큰 Ab12"`, [MIXED, LAST]],
      [`SECRETS={"a":"djNjZ,비번\u2005rA4RW"}'token=',${MIXED}`, ['djNjZ', MIXED]],
    ] as Array<[string, string[]]>) {
      for (const value of values) expect(redact(text)).not.toContain(value);
    }
  });

  it('가린 값 뒤에 적은 날짜와 금액은 그대로 둔다', () => {
    const [day, iso] = [['2026', '12', '31'].join('.'), ['2026', '12', '31'].join('-')];
    const dates = [` ${iso} 배포`, ` (${iso})`, ` ${['2026', '12월'].join('년 ')}`, ` ${['2026', '12', '31'].join('. ')}. 변경`];
    const nextLine = [`\n${day} 변경`, `\n\n${iso} 배포`, `\n${iso}T14:30:00Z INFO start`, '\n3033929원 입금', '\n2415418원'];
    const besides = [...dates, ' 3033929원 입금'];
    for (const [at, last] of twoDigits.entries()) {
      const name = NAMES[at % NAMES.length] ?? '';
      for (const word of ['minji0704', 'Summer', 'kim!8601', '8601']) {
        for (const after of word === '8601' ? nextLine : [...nextLine, ...besides]) {
          const text = name + word + last + after;
          expect(lines(redact(text)), text).toContain(`]${after}`);
        }
      }
      for (const digits of NAMES.slice(0, 2)) {
        for (const after of dates) expect(lines(redact(`${digits}0212${last}${after}`)), last).toContain(`]${after}`);
      }
      for (const after of [...nextLine, ...dates, ' 2415418원', ' / 2415418원']) {
        for (const front of after.includes('원') ? ['8601', '2024-8601'] : ['8601', '0102']) {
          const text = `token=${MIXED}/${name}kim!${front}${last}${after}`;
          expect(lines(redact(text)), text).toContain(after);
        }
      }
    }
  });

  it('같은 줄에 나눠 적은 번호로 읽히는 숫자만 함께 가린다', () => {
    const [front, back] = ['8601', '2415418'];
    for (const name of ['password: ', 'token=']) {
      for (const [at, last] of twoDigits.entries()) {
        const isDay = at >= 1 && at <= 31;
        expect(lines(redact(`${name}${front}${last} ${back} 끝`)), last).toContain(isDay ? '] 끝' : `] ${back} 끝`);
        expect(lines(redact(`${name}${front}${last}\n${back} 끝`)), last).toContain(`]\n${back} 끝`);
      }
      const [area, middle, last] = ['02', ...MOBILE.slice(1)];
      expect(redact(`${name}${written([area, middle, last], ' ', ' ')} 끝`)).not.toMatch(new RegExp(`${middle}|${last}`));
      expect(lines(redact(`${name}${area}\n${middle} ${last} 끝`))).toContain(`]\n${middle} ${last} 끝`);
      expect(lines(redact(`${name}${area} ${middle} 2013.\n1. 끝`))).toMatch(/^\D*\n1\. 끝/);
      expect(redact(`${name}${area}12 ${middle} ${last} 끝`)).toContain(`] ${middle} ${last} 끝`);
    }
  });

  it('코드에 적은 참조는 앞에 다른 인자가 있어도 그대로 둔다', () => {
    for (const gap of [',', ', ']) {
      for (const [open, close] of [['login(user', ')'], ['connect(host=h', `${gap}port=5432)`], ['const next = {id:user.id', '}'], ['save({id:user.id', '})'], ['f(암호화', ')']] as const) {
        for (const argument of ['password=form.password', 'token=req.token', 'token:session.token', 'api_key=readKey()', 'secret=vault.read(a,b)']) {
          const text = open + gap + argument + close;
          expect(lines(redact(text)), text).toContain(text);
        }
      }
    }
  });

  it('코드의 인자 자리에 적은 값은 앞에 다른 인자가 있어도 남지 않는다', () => {
    for (const front of ['login(user', `f(token=${MIXED}`, `f(비번 ${MIXED}`, 'const next = {id:user.id']) {
      for (const name of ['password=', 'token:', 'api_key=']) {
        for (const value of [LAST, DOTTED, LETTERS, SNAKE, `${LAST}.token`, `form.password/pwd=${LAST}`, `form.password|${LAST}`]) {
          const text = `${front},${name}${value})`;
          for (const secret of [MIXED, LAST, DOTTED, LETTERS, SNAKE]) expect(redact(text), text).not.toContain(secret);
        }
      }
    }
  });

  it('값 뒤에 이어 적은 숫자는 번호로 읽힐 때만 함께 가린다', () => {
    for (const name of ['password: ', 'token=', `token=${MIXED}/password: `]) {
      for (const birth of ['020628', '020101', '020930', '0310']) {
        for (const after of [' 5000원', ' 2026 12 31', ' 1234 건', ' (3000)']) expect(lines(redact(name + birth + after)), birth).toContain(`]${after}`);
      }
      for (const parted of ['02 0123 4567', '031-0123-4567', '010 / 0123 / 4567']) expect(redact(name + parted), parted).not.toMatch(/\d{3}/);
      expect(lines(redact(`${name}021231 5000원`))).toMatch(/\]원/);
      expect(redact(`${name}020628234 1234567 끝`)).not.toContain('1234567');
      for (const number of [LOCAL, MOBILE]) {
        for (const mark of [' ', '/', '_', '.']) expect(redact(`${name}02 ${number.join(mark)} 끝`)).not.toMatch(/\d{3}/);
        for (const mark of ['-', '/', ':', '：']) expect(redact(`${name}020628 5000${mark}${number.join('-')} 끝`)).not.toContain('5000');
        expect(redact(`${name}020628 5000원 ${number.join('-')} 끝`)).toContain('] 5000원 ');
      }
    }
  });

  it('암호화 방식의 이름은 그대로 둔다', () => {
    for (const method of ['TLS1.3', 'bcrypt2b', 'SHA256', 'AES-256']) {
      for (const name of ['DB 암호 ', '비밀번호 ']) {
        for (const word of ['암호화', '토큰화']) expect(redact(`${name}${method}${word} 설정`)).toContain(`${name}${method}${word} 설정`);
      }
    }
  });

  it('이름과 떨어뜨려 적은 값의 거리는 나눈 자리와 상관없다', () => {
    expect(redact(`주민번호(신청인 본인)/비번 ${RESIDENT}`)).not.toContain(RESIDENT);
    for (const length of [1_980, 1_990, 1_999]) {
      expect(redact(`curl ${'-H a/비번 '.repeat(200).slice(0, length)} -u svc:${MIXED}`)).not.toContain(MIXED);
    }
  });
});

/** 조각을 섞는 순서를 고정한 난수 */
function sequence(seed: number): (size: number) => number {
  let state = seed;
  return (size) => {
    state = (state * 48271) % 2147483647;
    return state % size;
  };
}

describe('나눠 읽은 자리와 그대로 읽은 자리', () => {
  it('앞에 값이 없거나 한글로 이어진 낱말이면 나누지 않는다', () => {
    for (const text of ['비밀번호는 만료됨', '메모: "암호는 만료됨"', '새비밀번호는 만료됨', '(비밀번호는 만료됨)', '토큰 / 비밀번호 / 암호']) {
      expect(splitBeforeNames(text)).toBeUndefined();
    }
  });

  it('받은 글로 되돌리지 못하면 자리를 주지 않는다', () => {
    expect(maskedRanges(MIXED, (one, mark) => mark({ rule: 'TOKEN', value: one }))).toHaveLength(1);
    expect(maskedRanges(MIXED, (one, mark) => mark({ rule: 'TOKEN', value: one.slice(1) }))).toBeUndefined();
  });

  it('두 번 읽어 같은 빈자리를 찾아도 표식은 하나다', () => {
    const empty = { start: 3, end: 3, open: '', close: '', rule: 'PASSWORD' } as const;
    expect(applyRanges('암호=', [empty, empty], plainMark)).toBe('암호=[REDACTED:PASSWORD]');
    expect(redactText('`DB_PASS=`, `"pass: "').match(/\[REDACTED:PASSWORD\]/g)).toHaveLength(1);
  });

  it('자리를 찾지 못하는 글은 한 번 읽은 결과를 쓴다', () => {
    const text = `token=${MIXED},비번: ${MIXED} \uFDD0 010 2468 1357`;
    expect(splitBeforeNames(text)).toBeDefined();
    expect(redactText(text)).toBe(redactOnce(text, plainMark));
  });

  it('번호의 가운데에서 끝난 자리는 번호의 끝까지 넓힌다', () => {
    for (const number of ['010-2468-1357', '(02) 524 6366', '+82 (0)10 2468 1357', '900101 - 1234567', '\uFF10\uFF11\uFF10 2468 1357', '\uFF0B\uFF18\uFF12 \uFF08\uFF10\uFF09\uFF11\uFF10 2468 1357', ['+82', '(0)', '10', '2468', '1357'].join('  -  ')]) {
      const text = `${MIXED} ${number}, 다음`;
      const [start, end] = [text.indexOf(number), text.indexOf(',')];
      expect([start + 3, start, end].map(numberEnds(text))).toEqual([end, start, end]);
    }
    const listed = ['01) ', ['010', '2468', '1357'].join('  -  ')].join('');
    for (const at of [6, 12, 18]) expect(numberEnds(listed)(at)).toBe(listed.length);
    for (const text of ['2026-12-30 14:00:05', '4096 8192 1024', 'v1.2.3 2468', '0412 1024 2048', '123456 1024000', '1202 2468 1024', '02 2468 10240']) expect(numberEnds(text)(4)).toBe(4);
    const joined = ['415', '010', '2468', '1357'].join(' ');
    expect([5, 12].map(numberEnds(joined))).toEqual([joined.length, joined.length]);
    const [front, next] = ['020628 5000', LOCAL.join('-')];
    for (const mark of [':', '：']) {
      const endAfter = (count: number): number => numberEnds(front + mark.repeat(count) + next)(4);
      expect([1, 8, 9].map(endAfter), mark).toEqual([front.length, front.length, 4]);
    }
  });

  it('한 자리에서 여러 꼴로 읽히는 번호는 온전하게 끝나는 꼴의 끝을 쓴다', () => {
    const wide = (written: string): string => written.replace(/\d/g, (char) => String.fromCharCode(char.charCodeAt(0) + 0xfee0));
    const [birth, rest] = ['021023', '1357946'];
    for (const between of [' - ', '-', ' ']) expect(numberEnds(birth + between + rest)(4)).toBe((birth + between + rest).length);
    expect([6, 11].map(numberEnds(`${birth} 1357${wide('946')}`))).toEqual([14, 14]);
    expect(numberEnds(`02 2461357${wide('23')}`)(2)).toBe(10);
    for (const masked of [redactOutboundText, (text: string) => redactOutboundText(redactText(text))]) {
      expect(masked(`--password 0412${wide(birth)} - ${rest} 끝`)).not.toMatch(/1357|946/);
    }
  });

  it('번호의 마지막 토막 가운데서는 다음 번호를 찾지 않는다', () => {
    for (const joined of [['02 2460505', '246', '1357'].join(' '), ['02 2460505', '2010', '2468', '1357'].join(' ')]) {
      expect(numberEnds(joined)(2)).toBe(joined.length);
    }
    const glued = [['900101', '8210246'].join(''), '1357'].join(' ');
    expect(numberEnds(glued)(4)).toBe(glued.length);
    expect(numberEnds(['8210246021023', '1357'].join(' '))(1)).toBe('8210246021023'.length);
    for (const after of [' 1024 2048', '\n20261231 143000', ' 512 1024']) {
      expect(numberEnds(`02 2468 3070${after}`)(2)).toBe('02 2468 3070'.length);
      expect(redactOutboundText(`--password 0412\uFF10\uFF11\uFF10 2468 3070${after} 끝`).endsWith(`${after} 끝`)).toBe(true);
      expect(numberEnds(`900101 1802674${after}`)(4)).toBe('900101 1802674'.length);
    }
  });

  it('값 뒤에 번호나 다른 숫자를 이어 적어도 값과 번호의 끝을 섞지 않는다', () => {
    for (const name of NAMES) {
      for (const value of ['0412', '02', 'ab0412', '+82', '0101']) {
        for (const gap of [' ', '\n', '\u3000', ' / ']) {
          for (const [head, middle, last] of [MOBILE, LOCAL]) {
            for (const [first, second] of [['-', '-'], ['\u2013', ' '], [' ', '  '], ['\u2013', '  ']]) {
              const text = name + value + gap + written([head, middle, last], first, second);
              const [once, twice] = [redactOutboundText(text), redactOutboundText(redactText(text))];
              // 번호를 통째로 두거나 통째로 가린다.
              for (const masked of [once, twice]) expect(masked.includes(last), text).toBe(masked.includes(middle));
            }
          }
        }
      }
      for (const after of [' 1024 2048', '\n20261231 끝', '\n- 2048 4096']) expect(redactText(`${name}q0412${after}`).endsWith(after)).toBe(true);
    }
  });

  it('온전한 번호 뒤에 이어 적은 숫자는 그대로 둔다', () => {
    for (const head of ['010-2468-', '031-246-', '+82 10-2468-', '415-555-', '(415) 555-']) {
      for (const last of ['1357', '0505', '0212', '8231']) {
        for (const after of [' 1024 2048 끝', '\n20261231 143000 끝', '\n2026 1230 끝', ' 512 256 끝']) {
          const [text, masked] = [`문의 ${head}${last}${after}`, `문의 [REDACTED:PHONE]${after}`];
          expect(redactText(text)).toBe(masked);
          // 보내는 글에서는 해외 번호의 끝 네 자리가 050x 이면 뒤의 숫자까지 번호로 읽는다.
          if (last !== '0505' || !head.includes('415')) expect(redactOutboundText(text)).toBe(masked);
        }
      }
    }
  });

  it('가린 자리 뒤에 숫자와 빗금을 두고 적은 번호도 가린다', () => {
    const next = ['02 465 7913', '031  465 7913'];
    for (const number of next) {
      for (const text of [`--password 0412\uFF10\uFF11\uFF10 2468 1357 1024/${number} 끝`, `--password 0412\uFF10\uFF11\uFF10 2468 \uFF11\uFF13\uFF15\uFF17 1024/${number} 끝`]) {
        for (const masked of [redactOutboundText(text), redactOutboundText(redactText(text))]) {
          expect(masked).toMatch(/ 1024\/\[REDACTED:PHONE\] 끝$/);
        }
      }
      for (const before of ['[REDACTED:PHONE]1/', '[REDACTED:PHONE]35794682/', '[REDACTED:PHONE]12 1024/', '[REDACTED:PHONE#2] 1024/', '246135792/']) {
        expect(redactOutboundText([before, number].join(''))).toBe(`${before}[REDACTED:PHONE]`);
      }
    }
    for (const date of ['2026/12/31', '2026/02/03 14:30', '2026/02 1430 1530']) {
      expect(redactOutboundText(`token=ab12cd34 ${date} 끝`)).toBe(`token=[REDACTED:TOKEN] ${date} 끝`);
    }
  });

  it('전각과 반각을 붙여 적거나 두 번호를 이어 적어도 번호를 끝까지 가린다', () => {
    const wide = (written: string): string => written.replace(/[\d_]/g, (char) => String.fromCharCode(char.charCodeAt(0) + 0xfee0));
    const [first, second] = [['2468', '1357'].join('-'), ['3579', '4681'].join('-')];
    for (const text of [
      `--password 02${wide('010')} ${second.replace('-', ' ')}`,
      ...['010', '070'].flatMap((area) => [
        `/+82 10-${second.replace('-', wide('_'))} 끝`,
        `/82 10  ${second.replace('-', '.')}${wide('1')}`,
        `/031) ${second}, 끝`,
      ].map((next) => `--password 0412${wide(area)} ${first}${next}`)),
    ]) {
      for (const masked of [redactOutboundText(text), redactOutboundText(redactText(text))]) {
        expect(masked, text).not.toMatch(/2468|1357|3579|4681/);
      }
    }
  });

  it('저장한 글을 보낼 때 번호의 한 토막도 남지 않는다', () => {
    for (const [name] of LEADING) {
      for (const number of [written([...MOBILE], '-', '-'), written([...MOBILE], '\u2013', '\u2013'), written([...SHORT], ' ', ' '), written([...ABROAD], ' ', ' ', ' ')]) {
        const stored = redactText(`token: ${MIXED})${name}${number}/비번: ${number}`);
        for (const part of number.split(/\D+/).slice(-2)) {
          expect(redactOutboundText(stored), name).not.toContain(part);
          expect(redactOutboundText(redactText(stored)), name).not.toContain(part);
        }
      }
    }
  });

  it('이어 적은 이름 뒤의 번호는 자리가 하나다', () => {
    const [, middle, last] = MOBILE;
    const iso = ['2026', '12', '31'].join('-');
    const abroad = [`2${middle.slice(1)}`, `-02${middle}`, ` 02${middle}`].map((rest) => `+82${rest} ${iso}`);
    for (const number of [`02 ${middle} ${iso}`, `010${middle} ${iso}`, `008210 ${middle}${last}`, ...abroad]) {
      const text = `token=${MIXED}/비밀번호: Summer${number}`;
      for (const masked of [redactText(text), redactOutboundText(text), redactOutboundText(redactText(text))]) {
        expect(masked, text).not.toMatch(new RegExp(`${middle}|${last}|2026`));
      }
    }
  });

  it('이름 뒤에 적은 번호는 나누는 기호가 달라도 자리가 하나다', () => {
    const [, middle, last] = MOBILE;
    for (const name of ['pw: ', 'token=', 'password: ']) {
      for (const [first, second] of [['-', '-'], [' ', ' '], ['  ', '  '], ['/', '/'], [' - ', '  '], ['  -  ', '  -  ']]) {
        for (const head of ['02', MOBILE[0], ABROAD.slice(0, 2).join(' ')]) {
          const text = name + written([head, middle, last], first, second);
          for (const masked of [redactText(text), redactOutboundText(text), JSON.stringify(redactOutboundStructured({ note: text }))]) {
            expect(masked.replace(/\[REDACTED:\w+\]/g, ''), text).not.toMatch(/\d/);
          }
        }
      }
    }
  });

  const pieces = [
    ...LEADING.map(([name]) => name), ...FOLLOWING, ...FIELDS, ...MARKS, MIXED, LETTERS, SNAKE, DIGITS, DOTTED, LAST, RESIDENT,
    ' ', '\n', '"', "'", '{', '}', '(', ')', '","', '": "', '_pass: ', '\u2005', '\u2014', '한글', '010-2468-1357', '[REDACTED:TOKEN]', '[REDACTED:AAAAA]',
  ];
  const moreNumbers: ReplaceNumbers = (text, change) => text.replace(/0\d{1,2}[-\u2014]\d{3,4}[-\u2014]\d{4}/g, (number) => change(number, 'PHONE'));
  const texts = [1, 2, 3].flatMap((seed) => {
    const next = sequence(seed * 7_919);
    return Array.from({ length: 1_500 }, () => Array.from({ length: 3 + next(8) }, () => pieces[next(pieces.length)] ?? '').join(''));
  });

  it('그대로 읽을 때 가리는 자리는 나눠 읽어도 모두 가린다', () => {
    let split = 0;
    for (const text of texts) {
      if (!splitBeforeNames(text)) continue;
      split += 1;
      for (const more of [undefined, moreNumbers]) {
        const [whole, both] = [redactOnce, redactWith].map((redact) => maskedRanges(text, (one, mark) => redact(one, mark, more)));
        expect(whole).toBeDefined();
        for (const { start, end } of whole ?? []) {
          expect(both?.some((range) => range.start <= start && end <= range.end), text).toBe(true);
        }
      }
    }
    expect(split).toBeGreaterThan(1_000);
  });

  it('가린 글을 되돌리면 받은 글이다', () => {
    for (const text of ["api key=''curl ", ...texts]) {
      // 규칙이 닫는 따옴표를 새로 적는 글은 한 번 읽어도 되돌아오지 않는다.
      if (text.includes('[REDACTED:') || maskedRanges(text, (one, mark) => redactOnce(one, mark))?.some(({ close }) => close !== '')) continue;
      const { texts: [sent = ''], restore } = redactTogether([text, MIXED]);
      expect(restore(sent), text).toBe(text);
    }
  });

  it('찾은 자리로 다시 만든 글이 규칙을 바로 쓴 결과와 같다', () => {
    for (const text of texts) {
      const ranges = maskedRanges(text, (one, mark) => redactOnce(one, mark));
      expect(applyRanges(text, ranges ?? [], plainMark)).toBe(redactOnce(text, plainMark));
    }
  });
});
