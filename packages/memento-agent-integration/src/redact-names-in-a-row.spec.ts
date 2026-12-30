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
    for (const number of ['010-2468-1357', '(02) 524 6366', '+82 (0)10 2468 1357', '900101 - 1234567', '\uFF10\uFF11\uFF10 2468 1357', ['+82', '(0)', '10', '2468', '1357'].join('  -  ')]) {
      const text = `${MIXED} ${number}, 다음`;
      const [start, end] = [text.indexOf(number), text.indexOf(',')];
      expect([start + 3, start, end].map(numberEnds(text))).toEqual([end, start, end]);
    }
    const listed = ['01) ', ['010', '2468', '1357'].join('  -  ')].join('');
    for (const at of [6, 12, 18]) expect(numberEnds(listed)(at)).toBe(listed.length);
    for (const text of ['2026-12-30 14:00:05', '4096 8192 1024', 'v1.2.3 2468', '0412 1024 2048', '123456 1024000']) expect(numberEnds(text)(4)).toBe(4);
  });

  it('값 뒤에 번호나 다른 숫자를 이어 적어도 값과 번호의 끝을 섞지 않는다', () => {
    const [phone, area] = [['010', '2468', '1357'], ['031', '2468', '1357']];
    for (const name of ['password: ', 'token=', '비밀번호: ']) {
      for (const value of ['0412', '02', 'ab0412', '+82', '0101']) {
        for (const gap of [' ', '\n', '\u3000', ' / ']) {
          for (const [head, middle, last] of [phone, area]) {
            for (const [first, second] of [['-', '-'], ['\u2013', ' '], [' ', '  '], ['\u2013', '  ']]) {
              const text = [name, value, gap, head, first, middle, second, last].join('');
              const [once, twice] = [redactOutboundText(text), redactOutboundText(redactText(text))];
              // 번호를 통째로 두거나 통째로 가린다.
              for (const masked of [once, twice]) expect(masked.includes(last ?? ''), text).toBe(masked.includes(middle ?? ''));
            }
          }
        }
      }
      for (const after of [' 1024 2048', '\n20261231 끝', '\n- 2048 4096']) expect(redactText(`${name}q0412${after}`).endsWith(after)).toBe(true);
    }
  });

  it('저장한 글을 보낼 때 번호의 한 토막도 남지 않는다', () => {
    for (const [name] of LEADING) {
      for (const number of ['010-2468-1357', '010\u20132468\u20131357', '(02) 524 6366', '+82 10 2468 1357']) {
        const stored = redactText(`token: ${MIXED})${name}${number}/비번: ${number}`);
        for (const part of number.split(/\D+/).slice(-2)) {
          expect(redactOutboundText(stored), name).not.toContain(part);
          expect(redactOutboundText(redactText(stored)), name).not.toContain(part);
        }
      }
    }
  });

  it('이름 뒤에 적은 번호는 나누는 기호가 달라도 자리가 하나다', () => {
    for (const name of ['pw: ', 'token=', 'password: ']) {
      for (const [first, second] of [['-', '-'], [' ', ' '], ['  ', '  '], ['/', '/'], [' - ', '  '], ['  -  ', '  -  ']]) {
        for (const head of ['02', '010', '+82 10']) {
          const text = `${name}${head}${first}2468${second}1357`;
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
