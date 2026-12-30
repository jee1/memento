import { describe, expect, it } from 'vitest';

import { redactOutboundStructured, redactOutboundText } from './outbound-patterns.js';
import { redactText } from './text-redaction.js';

const M = '[REDACTED:PHONE]';
const R = '[REDACTED:CREDENTIAL]';

describe('redactOutboundText', () => {
  it.each([
    ['010-2468-1357_통화', `${M}_통화`],
    ['Call_01024681357_20261230', `Call_${M}_20261230`],
    ['voice-Call-01024681357-2026', `voice-Call-${M}-2026`],
    ['통화 녹음 +82 10-2468-1357_20261230', `통화 녹음 ${M}_20261230`],
    ['tel01024681357x', `tel${M}x`],
    ['rec_010_2468_1357.m4a', `rec_${M}.m4a`],
    ['010-24681357', M],
    ['0102468-1357', M],
    ['010 24681357', M],
    ['010–2468–1357', M],
    ['010 - 2468 - 1357', M],
    ['010)2468-1357', M],
    ['+82-1024681357', M],
    ['+82 (0)10 2468 1357', M],
    ['82-10-2468-1357', M],
    ['821024681357', M],
    ['01124681357', M],
    ['011-246-1357_집', `${M}_집`],
    ['011-2461357', M],
    ['02-246-1357', M],
    ['02)246-1357', M],
    ['02) 2461357', M],
    ['031-2468-1357', M],
    ['02.2468.1357', M],
    ['070-2468-1357', M],
    ['07024681357', M],
    ['0505-246-1357', M],
    ['+82-2-246-1357', M],
    ['+82312461357', M],
    ['010－2468－1357', M],
    ['0082-10-2468-1357', M],
    ['00821024681357', M],
    ['050724681357', M],
    ['0507-24681357', M],
    ['080)246-1357', M],
    ['문의 010-2468-1357, 02-246-1357 로', `문의 ${M}, ${M} 로`],
    ['20261230_010-2468-1357', `20261230_${M}`],
    ['010_2468 1357 로', `${M} 로`],
    ['1.010-2468-1357\n2.02-246-1357', `1.${M}\n2.${M}`],
    ['3.900101-1234567', `3.${R}`],
    ['900101–1234567', R],
    ['scan_900101-1234567_v2.pdf', `scan_${R}_v2.pdf`],
    ['주민900101 － 1234567님', `주민${R}님`],
  ])('%s 를 표식으로 바꾼다', (text, expected) => {
    expect(redactOutboundText(text)).toBe(expected);
  });

  it.each([
    '2026-12-30 05:15:35', '20261230051535', '20261230-051535', '20261230-010203-1234', '2026-02-10 02:46:13.570', '20261230T010246+0900',
    '이슈 1834, PR 2208', 'mem_1798572518169_dqeeu838b', '1798574616711', '1798574616', '192.168.10.24:9001', '10.0.24.68', '0.01024681357', '3.0102468',
    '커밋 01024681357abcdef', 'v1.02.2468.1357', '1.010.2468', '합계 1,010,246,813원', '1,798,574,616',
    '주문 번호 010-24681357', '작업 번호: 02-246-1357', 'order id 010-24681357', '주문 2026-1230-0102468', '02-20261230', '0212345678', '1588-2468',
    '82.352941176%', '1.010246-13579', 'v1.010-2468-1357', '20900101-1234567', '901301-1234567', '900101-1234567890', '주문 번호 900101-1234567_a',
    '3f0102ab-0102-4681-8357-01024681357a', '4010-2468-1357-2468', '0x01024681357', '2015-2016, 2026-2027', '2026-02-246-1357', '12-30 02:46',
  ])('%s 는 그대로 둔다', (text) => {
    expect(redactOutboundText(text)).toBe(text);
  });

  it.each([
    ['pw: 010 - 2468 - 1357 로', 'pw: [REDACTED:PASSWORD] 로'],
    ['token=010 2468 1357_a 끝', 'token=[REDACTED:TOKEN] 끝'],
    ['password: 02 246-1357', 'password: [REDACTED:PASSWORD]'],
    ['--password 031\t2468-1357 x', '--password [REDACTED:PASSWORD] x'],
    ['key=(555) 123-4567:010 9876 5432- 끝', 'key=[REDACTED:CREDENTIAL] 끝'],
    ['비밀번호는 +82 2 246 1357 이다', '비밀번호는 [REDACTED:PASSWORD] 이다'],
    ['token: 900101 – 1234567_a 끝', 'token: [REDACTED:TOKEN] 끝'],
  ])('이름이 붙은 번호 %j 도 다른 값과 같은 자리까지 가린다', (text, expected) => {
    expect(redactOutboundText(text)).toBe(expected);
    expect(redactOutboundStructured({ note: [text] })).toEqual({ note: [expected] });
  });

  it('저장할 때 쓰는 규칙의 결과에 이어서 쓴다', () => {
    const text = 'DB_PASSWORD=Kx7mQ2vLp9RtW4 담당 kim@example.com 010-2468-1357 010-24681357';
    expect(redactOutboundText(text)).toBe(redactText(text).replace('010-24681357', M));
  });

  it('긴 글도 길이에 비례해 끝난다', () => {
    for (const unit of ['010-', '0', '02)', '+82 ', 'a1', '010 2468 ', '주문 번호 ', '0a-', '01024681357 ', '1.', '1.010-2468-', '900101-', '82.', '1.900101 - ']) {
      const text = unit.repeat(Math.ceil(400_000 / unit.length));
      const started = performance.now();
      redactOutboundText(text);
      expect(performance.now() - started).toBeLessThan(3_000);
    }
  });
});

describe('redactOutboundStructured', () => {
  it('칸의 이름과 안쪽 글, 식별자 칸까지 보고 모양과 순서는 그대로 둔다', () => {
    expect(redactOutboundStructured({
      call_id: 'Call_01024681357_2026', file_id: 'scan_900101-1234567', steps: ['02-246-1357 로 건다', { '010-24681357_a': 1, '010-13572468_a': 2 }], password: 'Kx7mQ2vLp9RtW4', count: 3, none: null,
    })).toEqual({
      call_id: `Call_${M}_2026`, file_id: `scan_${R}`, steps: [`${M} 로 건다`, { [`${M}_a`]: 1, [`${M}_a#1`]: 2 }], password: '[REDACTED:PASSWORD]', count: 3, none: null,
    });
  });
});
