import { describe, expect, it } from 'vitest';

import { redactOutboundText } from './outbound-patterns.js';
import { combineRedactions, prepareRedaction, redactTogether } from './redact-together.js';

const VALUE = 'Kx7mQ2vLp9RtW4';
/** 번호와, 표식 뒤에 남기도 하는 부호를 뗀 글 */
const unnumbered = (text: string) => text.replace(/(\[REDACTED:[A-Z_]+)(?:#\d+)?\][.,:;)\]}]*/g, '$1]');

describe('redactTogether', () => {
  it('같은 규칙의 값이 둘 이상이면 값마다 번호를 붙이고 같은 값은 같은 번호다', () => {
    expect(redactTogether(['담당 kim@example.com', '담당 lee@example.com', 'kim@example.com 에게 묻는다']).texts).toEqual([
      '담당 [REDACTED:EMAIL#1]', '담당 [REDACTED:EMAIL#2]', '[REDACTED:EMAIL#1] 에게 묻는다',
    ]);
  });

  it('값이 하나뿐인 규칙에는 번호를 붙이지 않는다', () => {
    expect(redactTogether([`DB_PASSWORD=${VALUE} 담당 kim@example.com`, `DB_PASSWORD=${VALUE}`]).texts).toEqual([
      'DB_PASSWORD=[REDACTED:PASSWORD] 담당 [REDACTED:EMAIL]', 'DB_PASSWORD=[REDACTED:PASSWORD]',
    ]);
  });

  it('입력에 적혀 있던 표식은 그대로 두고 새로 가린 값과 구별한다', () => {
    const { texts, restore } = redactTogether(['담당 [REDACTED:EMAIL]', '담당 kim@example.com']);
    expect(texts).toEqual(['담당 [REDACTED:EMAIL]', '담당 [REDACTED:EMAIL#1]']);
    expect(texts.map(restore)).toEqual(['담당 [REDACTED:EMAIL]', '담당 kim@example.com']);
  });

  it('입력에 적혀 있던 번호 다음부터 번호를 붙인다', () => {
    const originals = ['담당 [REDACTED:EMAIL#1]', '담당 kim@example.com', '담당 lee@example.com', '[REDACTED:PHONE]'];
    const { texts, restore } = redactTogether(originals);
    expect(texts).toEqual(['담당 [REDACTED:EMAIL#1]', '담당 [REDACTED:EMAIL#2]', '담당 [REDACTED:EMAIL#3]', '[REDACTED:PHONE]']);
    expect(texts.map(restore)).toEqual(originals);
  });

  it('이미 가린 자리에는 새 번호를 붙이지 않는다', () => {
    const originals = ['password=[REDACTED:PASSWORD]', `password=${VALUE}`, 'http://a[REDACTED:TOKEN]:b@example.com'];
    expect(redactTogether(originals).texts).toEqual([
      'password=[REDACTED:PASSWORD]', 'password=[REDACTED:PASSWORD#1]', 'http://a[REDACTED:TOKEN]:[REDACTED:PASSWORD#2]@example.com',
    ]);
  });

  it('표식 사이의 글이 값 안에도 있을 때 값마다 제 번호를 쓴다', () => {
    const phones = ['010 1234 5678 kim@example.com', '010 9876 5432 lee@example.com'];
    const keyBlock = `-----BEGIN PRIVATE KEY-----\n${VALUE}\n-----END PRIVATE KEY-----\nkim@example.com`;
    const yaml = `password: |\n  ${VALUE}\n  ${VALUE}\nlee@example.com\n010-1234-5678`;
    const { texts, restore } = redactTogether([...phones, keyBlock, yaml]);
    expect(texts).toEqual([
      '[REDACTED:PHONE#1] [REDACTED:EMAIL#1]', '[REDACTED:PHONE#2] [REDACTED:EMAIL#2]',
      '[REDACTED:PRIVATE_KEY_MATERIAL]\n[REDACTED:EMAIL#1]',
      'password: |\n  [REDACTED:CREDENTIAL]\n[REDACTED:EMAIL#2]\n[REDACTED:PHONE#3]',
    ]);
    expect(texts.map(restore)).toEqual([...phones, keyBlock, yaml]);
  });

  it('임시 표식의 이름이 적힌 글은 번호 없이 가리고 다른 글에는 번호를 붙인다', () => {
    const originals = ['[REDACTED:EMAIL_ZQZQ] kim@example.com', 'lee@example.com'];
    const { texts, restore } = redactTogether(originals);
    expect(texts).toEqual(['[REDACTED:EMAIL_ZQZQ] [REDACTED:EMAIL]', '[REDACTED:EMAIL#1]']);
    expect(texts.map(restore)).toEqual([texts[0], originals[1]]);
  });

  it('번호를 붙인 글이 글 하나를 가린 결과와 어긋나면 번호 없이 보낸다', () => {
    const text = 'Authorization: \\"lee@example.com=\\"비밀번호는 ';
    const { texts } = redactTogether([text, 'kim@example.com', `token=${VALUE}`]);
    expect(texts).toEqual([redactOutboundText(text), '[REDACTED:EMAIL]', 'token=[REDACTED:TOKEN#1]']);
    const long = `비밀번호는 ${'a1'.repeat(49)}password=${VALUE}`;
    expect(redactTogether([long, 'lee@example.com', 'jun@example.com']).texts[0]).toBe(redactOutboundText(long));
  });

  it('뒤에 붙은 문장 부호와 괄호만 다르면 같은 번호를 쓰고 그 글자는 글에 남긴다', () => {
    const originals = [`DB_PASSWORD=${VALUE}`, `접속은 DB_PASSWORD=${VALUE}. 그다음`, `(DB_PASSWORD=${VALUE})`, `DB_PASSWORD=${VALUE}8`];
    const { texts, restore } = redactTogether(originals);
    expect(texts).toEqual([
      'DB_PASSWORD=[REDACTED:PASSWORD#1]', '접속은 DB_PASSWORD=[REDACTED:PASSWORD#1]. 그다음', '(DB_PASSWORD=[REDACTED:PASSWORD#1])', 'DB_PASSWORD=[REDACTED:PASSWORD#2]',
    ]);
    expect(texts.map(restore)).toEqual(originals);
    expect(redactTogether(originals.slice(0, 3)).texts[1]).toBe('접속은 DB_PASSWORD=[REDACTED:PASSWORD]. 그다음');
  });

  it('부호가 값의 일부인지 알 수 없으면 부호까지 가린다', () => {
    expect(redactTogether([`DB_PASSWORD=${VALUE}.`]).texts).toEqual(['DB_PASSWORD=[REDACTED:PASSWORD]']);
    expect(redactTogether([`DB_PASSWORD=${VALUE}`, `password="${VALUE}."`, `DB_PASSWORD=${VALUE}.`]).texts).toEqual([
      'DB_PASSWORD=[REDACTED:PASSWORD#1]', 'password="[REDACTED:PASSWORD#2]"', 'DB_PASSWORD=[REDACTED:PASSWORD#2]',
    ]);
    expect(redactTogether([`DB_PASSWORD=${VALUE}`, `DB_PASSWORD=${VALUE}!`, `DB_PASSWORD=${VALUE}(1)`]).texts).toEqual([
      'DB_PASSWORD=[REDACTED:PASSWORD#1]', 'DB_PASSWORD=[REDACTED:PASSWORD#2]', 'DB_PASSWORD=[REDACTED:PASSWORD#3]',
    ]);
  });

  it('표기가 다른 값은 번호도 다르다', () => {
    const originals = ['010-2468-1357_통화', '01024681357', 'Call_01024681357_2026'];
    const { texts, restore } = redactTogether(originals);
    expect(texts).toEqual(['[REDACTED:PHONE#1]_통화', '[REDACTED:PHONE#2]', 'Call_[REDACTED:PHONE#2]_2026']);
    expect(texts.map(restore)).toEqual(originals);
  });

  it('빈칸을 넣어 쓴 번호는 빈칸의 종류까지 원래대로 되돌린다', () => {
    for (const space of [' ', '\t', '\n', '\r', '\v', '\f', '\u00a0', '\u1680', '\u2000', '\u200a', '\u2028', '\u2029', '\u202f', '\u205f', '\u3000', '\ufeff']) {
      const originals = [
        `010${space}1234${space}5678 에 건다`, `token=${VALUE}/010${space}1234${space}5678`, `900101-${space}1234567`, '010-1234-5678 과 010 9876 5432',
      ];
      const { texts, restore } = redactTogether(originals);
      expect(texts).toEqual(['[REDACTED:PHONE#1] 에 건다', 'token=[REDACTED:TOKEN]', '[REDACTED:CREDENTIAL]', '[REDACTED:PHONE#2] 과 [REDACTED:PHONE#3]']);
      expect(texts.map(restore)).toEqual(originals);
    }
  });

  it('이름을 적은 글이 값 안에 들어도 원래대로 되돌린다', () => {
    const originals = ['password="Zx9madeupQ7,비번 made" 확인', 'token="abc12made,password is made" 확인'];
    const { texts, restore } = redactTogether(originals);
    expect(texts).toEqual(['password="[REDACTED:PASSWORD]" 확인', 'token="[REDACTED:TOKEN]" 확인']);
    expect(texts.map(restore)).toEqual(originals);
  });

  it.each(['\u1680', '\u205f', '\u2008'])('번호 안의 드문 빈칸도 원래대로 되돌린다', (space) => {
    const originals = ['1357', '1358'].map((last) => `${['010', '2468', last].join(space)}/비번 ${VALUE}`);
    const { texts, restore } = redactTogether(originals);
    expect(texts).toEqual(['[REDACTED:PHONE#1]/비번 [REDACTED:PASSWORD]', '[REDACTED:PHONE#2]/비번 [REDACTED:PASSWORD]']);
    expect(texts.map(restore)).toEqual(originals);
  });

  it('빈칸이 다른 번호는 다른 값으로 센다', () => {
    const { texts } = redactTogether(['010 1234 5678', '010\u00a01234\u00a05678', '010 1234 5678']);
    expect(texts).toEqual(['[REDACTED:PHONE#1]', '[REDACTED:PHONE#2]', '[REDACTED:PHONE#1]']);
  });

  it('글자로 쓰지 않는 코드 값이 든 글도 글 하나를 가린 결과와 같다', () => {
    for (const code of ['\uFDD0', '\uFDD9', '\uFDEF']) {
      const text = `${code} 010 1234 5678 ${code} DB_PASSWORD=${VALUE}${code}`;
      expect(redactTogether([text]).texts).toEqual([redactOutboundText(text)]);
      expect(redactTogether([`${code} 보통 글`]).texts).toEqual([`${code} 보통 글`]);
    }
  });

  it('한 번 읽어 둔 글을 여러 묶음에 써도 묶음마다 번호를 새로 붙인다', () => {
    const [kim, lee, plain] = ['담당 kim@example.com', '담당 lee@example.com', '보통 글'].map(prepareRedaction);
    expect(combineRedactions([kim!, lee!]).texts).toEqual(['담당 [REDACTED:EMAIL#1]', '담당 [REDACTED:EMAIL#2]']);
    expect(combineRedactions([lee!, plain!]).texts).toEqual(['담당 [REDACTED:EMAIL]', '보통 글']);
  });

  it('앞부분만 만들어도 보이는 글은 같고 번호는 그 안의 값으로 정한다', () => {
    const texts = [`${'담당 kim@example.com, lee@example.com. '.repeat(3)}끝`, '보통 글이 이어진다'].map(prepareRedaction);
    const whole = combineRedactions(texts).texts;
    for (let chars = 25; chars < 130; chars += 1) {
      expect(combineRedactions(texts, chars).texts).toEqual(whole.map((text) => text.slice(0, chars)));
    }
    const far = prepareRedaction(`담당 kim@example.com ${'가'.repeat(100)} 담당 lee@example.com`);
    expect(combineRedactions([far], 30).texts).toEqual([`담당 [REDACTED:EMAIL] ${'가'.repeat(10)}`]);
    expect(combineRedactions([far]).texts[0]).toContain('[REDACTED:EMAIL#2]');
  });

  it('가린 자리를 원래 글의 자리로 알려 준다', () => {
    const original = '담당 kim@example.com, [REDACTED:PHONE] 010-2468-1357 끝';
    const { texts: [text], spans } = redactTogether([original]);
    expect(text).toBe('담당 [REDACTED:EMAIL], [REDACTED:PHONE] [REDACTED:PHONE#1] 끝');
    expect(spans(text!).map(({ start, end, marker }) => [original.slice(start, end), marker])).toEqual([
      ['kim@example.com', '[REDACTED:EMAIL]'],
      ['010-2468-1357', '[REDACTED:PHONE#1]'],
    ]);
    expect(spans('값이 없는 글 [REDACTED:PHONE]')).toEqual([]);
  });

  it('가릴 값이 없는 글은 한 글자도 바꾸지 않는다', () => {
    const texts = ['', '비밀번호는 석 달마다 바꾼다  🏠\n', '커밋 3078fb26 $& $1 [REDACTED:', '토큰 수 1200'];
    expect(redactTogether(texts).texts).toEqual(texts);
    expect(redactTogether([]).texts).toEqual([]);
  });

  it('되돌리면 원문이고, 번호와 표식 뒤의 부호를 떼면 글마다 가린 결과와 같다', () => {
    const pieces = [
      `DB_PASSWORD=${VALUE}`, `DB_PASSWORD=${VALUE}8,`, `--token ${VALUE}`, `password is ${VALUE}.`, 'kim@example.com', 'lee@example.com',
      `Authorization: Bearer ${VALUE}abc`, `{"api_key": "${VALUE}"}`, `postgres://kim:${VALUE}@db/x`, '010-1234-5678', '010 9876 5432', '555\u00a0123\t4567', '900101\n-\u30001234567', 'pw: 02 246-1357', '010 2468 1357_a', 'Call_01024681357_2026', '[REDACTED:EMAIL]', '[REDACTED:EMAIL#1]',
      `password: |\n  ${VALUE}\n  ${VALUE}\n`, `-----BEGIN PRIVATE KEY-----\n${VALUE}\n-----END PRIVATE KEY-----`, `비밀번호는 ${VALUE}를 쓴다`,
      'password=[REDACTED:PASSWORD]', '보통 글', '비밀번호', ' ', '\n', ',', '"', '$&',
    ];
    let seed = 7;
    const pick = () => pieces[(seed = (seed * 48271) % 2147483647) % pieces.length]!;
    for (let round = 0; round < 3000; round += 1) {
      const originals = [0, 1, 2].map(() => Array.from({ length: 1 + (round % 7) }, pick).join(round % 2 ? ' ' : ''));
      const { texts, restore } = redactTogether(originals);
      expect(texts.map(unnumbered)).toEqual(originals.map((text) => unnumbered(redactOutboundText(text))));
      expect(texts.map(restore)).toEqual(originals);
    }
  }, 30_000);

  it('빈칸과 글자의 폭이 섞인 번호도 원래 적힌 대로 되돌린다', () => {
    const wide = (digits: string) => digits.replace(/\d/g, (digit) => String.fromCharCode(digit.charCodeAt(0) + 0xfee0));
    const originals = [wide('010-2468-1357'), [wide('02'), '246', wide('1357')].join('\u3000'), ['031', '246', '1357'].join(' \t'), ['010', '1357', '2468'].join('/')].map((number) => `담당 ${number} 로, 다음 줄\n`);
    const { texts, restore } = redactTogether(originals);
    expect(texts).toEqual([1, 2, 3, 4].map((order) => `담당 [REDACTED:PHONE#${order}] 로, 다음 줄\n`));
    expect(texts.map(restore)).toEqual(originals);
  });

  it('값이 다르면 보내는 글도 다르다', () => {
    for (const make of [(v: string) => `DB_PASSWORD=${v} 이고 3층`, (v: string) => `${v}@example.com`, (v: string) => `curl -u kim:${v} https://example.com`]) {
      const [a, b] = redactTogether([make(VALUE), make(`${VALUE}8`)]).texts;
      expect(a).not.toBe(b);
    }
  });
});
