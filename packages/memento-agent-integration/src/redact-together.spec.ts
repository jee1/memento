import { describe, expect, it } from 'vitest';

import { redactTogether } from './redact-together.js';
import { redactText } from './text-redaction.js';

const VALUE = 'Kx7mQ2vLp9RtW4';
const unnumbered = (text: string) => text.replace(/(\[REDACTED:[A-Z_]+)#\d+\]/g, '$1]');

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

  it('임시 표식의 이름이 적힌 글이 있으면 번호 없이 글마다 가린다', () => {
    const originals = ['[REDACTED:EMAIL_ZQZQ] kim@example.com', 'lee@example.com'];
    const { texts, restore } = redactTogether(originals);
    expect(texts).toEqual(['[REDACTED:EMAIL_ZQZQ] [REDACTED:EMAIL]', '[REDACTED:EMAIL]']);
    expect(texts.map(restore)).toEqual(texts);
  });

  it('가릴 값이 없는 글은 한 글자도 바꾸지 않는다', () => {
    const texts = ['', '비밀번호는 석 달마다 바꾼다  🏠\n', '커밋 3078fb26 $& $1 [REDACTED:', '토큰 수 1200'];
    expect(redactTogether(texts).texts).toEqual(texts);
    expect(redactTogether([]).texts).toEqual([]);
  });

  it('되돌리면 원문이고, 번호를 떼면 글마다 가린 결과와 같다', () => {
    const pieces = [
      `DB_PASSWORD=${VALUE}`, `DB_PASSWORD=${VALUE}8,`, `--token ${VALUE}`, `password is ${VALUE}.`, 'kim@example.com', 'lee@example.com',
      `Authorization: Bearer ${VALUE}abc`, `{"api_key": "${VALUE}"}`, `postgres://kim:${VALUE}@db/x`, '010-1234-5678', '010 9876 5432', '[REDACTED:EMAIL]', '[REDACTED:EMAIL#1]',
      `password: |\n  ${VALUE}\n  ${VALUE}\n`, `-----BEGIN PRIVATE KEY-----\n${VALUE}\n-----END PRIVATE KEY-----`, `비밀번호는 ${VALUE}를 쓴다`,
      'password=[REDACTED:PASSWORD]', '보통 글', '비밀번호', ' ', '\n', ',', '"', '$&',
    ];
    let seed = 7;
    const pick = () => pieces[(seed = (seed * 48271) % 2147483647) % pieces.length]!;
    for (let round = 0; round < 3000; round += 1) {
      const originals = [0, 1, 2].map(() => Array.from({ length: 1 + (round % 7) }, pick).join(round % 2 ? ' ' : ''));
      const { texts, restore } = redactTogether(originals);
      expect(texts.map(unnumbered)).toEqual(originals.map((text) => unnumbered(redactText(text))));
      expect(texts.map(restore)).toEqual(originals);
    }
  });

  it('값이 다르면 보내는 글도 다르다', () => {
    for (const make of [(v: string) => `DB_PASSWORD=${v} 이고 3층`, (v: string) => `${v}@example.com`, (v: string) => `curl -u kim:${v} https://example.com`]) {
      const [a, b] = redactTogether([make(VALUE), make(`${VALUE}8`)]).texts;
      expect(a).not.toBe(b);
    }
  });
});
