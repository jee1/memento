import { describe, expect, it } from 'vitest';

import { redactOutboundStructured, redactOutboundText } from './outbound-patterns.js';
import { redactTogether } from './redact-together.js';
import { redactText } from './text-redaction.js';

const M = '[REDACTED:PHONE]';
const R = '[REDACTED:CREDENTIAL]';
const SEPARATORS = ['-', ' ', '  ', '  -  ', '/', '  /  ', ''];
const toFullWidth = (char: string): string => String.fromCharCode(char.charCodeAt(0) + 0xfee0);
const fullWidthDigits = (text: string): string => text.replace(/\d/g, toFullWidth);
const fullWidth = (text: string): string => text.replace(/[\d()+./]/g, toFullWidth).replaceAll(' ', '\u3000');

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
    ['02 246 1357', M],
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
    '회의 02 1030-1230 예정', 'Dec 02 1030-1230', 'Dec 02 2030-2200', 'December 02 2026 1530', 'Sept. 02 2015-1130', 'May 02 2015-1130', '2026 12 02 2030-2200', '12월 02 2030-2200', '2026. 12. 02 2030-2200', '02 0900-1800', '회의 09:00-10:30',
    '02) 2024 2025', '할 일\n  02) 2024 2025 예산', '크기 031 1024 2048', '측정 0.02468 1357', 'v1.22.0', '#2208', 'cb1e4ce8', '12,500원', '10 000 건', 'port 9001',
  ])('%s 는 그대로 둔다', (text) => {
    expect(redactOutboundText(text)).toBe(text);
  });

  it.each([
    ['02 2024 2025', M],
    ['전화: 02) 2024 2025', `전화: ${M}`],
    ['회의 02 2030-2200', `회의 ${M}`],
    ['031 1234-5678', M],
    ['02)1234-5678', M],
    ['02.1030.1230', M],
    ['Dec 02 2468-1357', `Dec ${M}`],
    ['Marketing 02 2015-1130', `Marketing ${M}`],
    ['마감 12월\n02 2015-1130', `마감 12월\n${M}`],
  ])('앞의 글로 날짜나 목록 번호인지 갈리지 않는 %j 는 번호로 본다', (text, expected) => {
    expect(redactOutboundText(text)).toBe(expected);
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

  it.each([
    ['010', '2468'], ['011', '246'], ['02', '246'], ['02', '2468'], ['031', '246'], ['051', '2468'], ['070', '2468'], ['080', '246'], ['0505', '246'], ['0507', '2468'], ['+82 10', '2468'], ['+82 2', '246'], ['+82/10', '2468'], ['+82/2', '246'], ['+82 70', '2468'], ['+82/70', '2468'],
  ])('%s, %s 로 시작하는 번호는 나누는 기호와 글자의 폭이 달라도 같은 자리를 가린다', (head, middle) => {
    for (const first of SEPARATORS) {
      for (const second of SEPARATORS) {
        const number = [head, first, middle, second, '1357'].join('');
        for (const [before, after] of [['', ''], ['전화: ', ' 로'], ['담당 ', '입니다.'], ['Call_', '_20261230'], ['(', '), 끝']]) {
          for (const written of [number, fullWidthDigits(number), fullWidth(number)]) {
            expect(redactOutboundText(`${before}${written}${after}`)).toBe(`${before}${M}${after}`);
          }
        }
      }
    }
  });

  it.each([
    [['02', '246', '1357'].join('-'), ['031', '2468', '1357'].join('-')],
    [['02', '246', '1357'].join(''), ['031', '246', '1357'].join('')],
    ...['.', ' ', '\t', '\u00a0'].map((mark) => [['02', '246', '1357'].join(mark), ['031', '246', '1357'].join('-')]),
    [['02) 246', '1357'].join('-'), ['031', '246', '1357'].join('-')],
    [['02', '24681357'].join('-'), ['02', '24681358'].join('-')],
    [['02', '2468', '1357'].join('  '), ['02', '2468', '1358'].join('  ')],
  ])('빗금으로 이어 적은 두 번호를 모두 가린다 (%#)', (first, second) => {
    expect(redactOutboundText(`${first}/${second}`)).toBe(`${M}/${M}`);
  });

  it.each([
    [['구역 02-246/', ''], ['0505', '246', '1357'].join('-')],
    [['번호 ', ''], ['02', '2077', '2012'].join('/')],
    [['홍길동, ', ''], ['02) 2077', '2012'].join(' ')],
    [['', ''], ['010', '2468', '1357'].join('\uff3f')],
    [['https://example.com/', '/a'], ['010', '24681357'].join('-')],
    ...['02 ', '02  ', '02)  ', '010  ', '02  2468  '].map((before): [[string, string], string] => [[before, ''], ['0505', '246', '1357'].join('-')]),
    [['1\uff0e', ''], ['010', '24681357'].join('-')],
    [['2\uff0f', ''], ['02', '246', '1357'].join('-')],
    [['3 ', '\uff11'], ['070', '2468', '1357'].join('-')],
    [['\uff08', ''], fullWidth(['02) 246', '1357'].join('-'))],
    [['101) 2022 2023, ', ''], ['02) 2077', '2012'].join(' ')],
    [['지점 01) 2022 2023, ', ''], ['02) 2022', '2012'].join(' ')],
    [['홍길동 01) 010, ', ''], ['02) 2022', '2012'].join(' ')],
    [['01) ', ''], ['010', '2468', '1357'].join('  ')],
    [['02) ', ''], ['010', '2468', '1357'].join('  ')],
    [['031  ', ''], ['070', '2468', '1357'].join('  ')],
    [['02) ', ''], fullWidthDigits(['070', '2468', '1357'].join('-'))],
    [['연락 ', ''], ['+82 (0)  10', '2468', '1357'].join('-')],
    [['', 'fax'], ['02', '2468', '1357'].join('')],
    [['팩스F', ''], ['02', '2468', '1357'].join('')],
    [['', 'F'], ['02', '2468', '1357'].join('')],
    [['본사1:', ''], ['02', '2468', '1357'].join('')],
    [['본사1:', ''], ['02', '24681357'].join('-')],
    [['1:', ''], ['02', '2468', '1357'].join('')],
    [['연락처/', ''], ['010', '2468', '1357'].join('/')],
    [['', '\\n다음'], ['010', '2468', '1357'].join('/')],
  ])('앞의 글과 붙은 기호가 달라도 번호의 자리만 가린다 (%#)', ([before, after], number) => {
    expect(redactOutboundText(`${before}${number}${after}`)).toBe(`${before}${M}${after}`);
  });

  it.each([
    ['이슈와 PR 번호', ['이슈 1834, PR 2208', '#0246', 'PR 2213/2208']],
    ['붙여 쓴 날짜와 시각', ['20260224153045', '20260224153045123', '20260224-153045', '20260224_153045', 'PXL_20260224_023045123.jpg', '20260224T023045123Z', '20260224T023045-0500', '202602241530', '260224153045', '02241530', '2026-0224153045', '2026-02-24T15:30:45.246']],
    ['초와 밀리초 시각', ['1798574616', '1798574616711', '1798574616711000']],
    ['기억 ID', ['mem_1798572518169_dqeeu838b', 'mem_1798572518169_02468a357', 'mem_1798572518169_a24681357']],
    ['커밋', ['0224681a', '022468135a', '0224681357ab', 'a0224681357', '3b0224681357', '3f0102ab-0102-4681-8357-01024681357a']],
    ['포트와 IP', ['port 9001', '9001:9001', '10.0.24.68', '192.168.10.24/24', '02.24.68.13']],
    ['버전', ['v1.22.0', '24.24.0', 'v02.246.13']],
    ['금액과 소수', ['1,798,574,616원', '10 000 000', '0.0224681357', '3.0224681357', '0.022468 1357']],
    ['빗금 날짜', ['2026/02/24', '02/24/2026', '02/2026', '2026/02/24 1530', '02/2026 1530', '02/2024-2025', '02/20261230', '02/24 1530-1630', '2026-12-02/2468 1357', '12-02 / 9201 2026-07']],
    ['경로', ['/010/2468/1357/', 'data/010/2468/1357', '010/2468/1357/a.png', '010/2468/1357.png', 'src/02/2468/index.ts', 'data/사진/010/2468/1357', String.raw`C:\031/246/1357`, String.raw`010/2468/1357\a`]],
    ['주소', ['https://example.com/a/0224681357', 'https://example.com/?id=0224681357&x=1', 'http://example.com/010/2468/1357', 'https://example.com/p?d=010/2468/1357', 'ftp://example.com/a/0224681357', 'www.example.com/a/0224681357']],
    ['시각 범위와 크기', ['회의 02 1030-1230', 'Dec 02 2030-2200', 'Dec 02  2030-2200', 'Dec 02 2030 2200', '12월 02 2030-2200', '02 0900-1800', '크기 031 1024 2048', '크기 031/1024/2048', '02 20261230', '10:20:02 2048 4096', '오후3:02 2048 4096', '새벽3:02 2048 4096', '20260224/02 2048 4096', '우편번호 02468 2026년']],
    ['대표번호', ['1588-2468', '1588 2468', '15882468', '1588/2468']],
    ['파일 이름과 요청 식별자', ['IMG_0224681357.jpg', 'DSC0224681357.jpg', 'scan0224681357.png', 'toolu_01Xq0224681357Kp', 'invoice #0224681357']],
    ['긴 숫자', ['0800024681', '00224681357', '0224681357246', '02246813572468135724', '90224681357', '0315467913246', '010/2468/13579', '9010/2468/1357', '02  246  13579']],
  ])('%s 는 빈칸이 두 개거나 전각으로 적어도 그대로 둔다', (_name, texts) => {
    for (const text of texts) {
      for (const written of [text, text.replaceAll(' ', '  '), fullWidthDigits(text), fullWidth(text)]) {
        expect(redactOutboundText(written)).toBe(written);
        expect(redactOutboundText(`기록 ${written} 확인`)).toBe(`기록 ${written} 확인`);
      }
    }
  });

  it('전각으로 적어도 반각과 같은 자리를 가린다', () => {
    const written = ['02', '010', '2468', '1357'].join('.');
    expect(redactOutboundText(written)).toContain(M);
    expect(redactOutboundText(fullWidth(written))).toBe(fullWidth(redactOutboundText(written)));
  });

  it('이어 적은 번호가 겹치면 한 자리로 가린다', () => {
    const [mobile, service, internet] = ['010', '0505', '070'];
    for (const written of [
      `${internet}  ${mobile}  1357 ${service} 2461357`,
      `${internet}-${mobile}/1030-1357`,
      `${mobile} ${internet}  1357) ${service} ${mobile}  2012`,
    ]) expect(redactOutboundText(written)).toBe(M);
  });

  it('주소 뒤에 이어 적은 번호는 가린다', () => {
    const number = ['02', '2468', '1357'].join('');
    for (const mark of [')', '(', ',', '|', '"', "'", '`', '<', '>', ']', '}', ';', '*', '\\n', '。', '、', '，', '에 ', '로', ' ']) {
      expect(redactOutboundText(`https://example.com/a${mark}${number}`)).toBe(`https://example.com/a${mark}${M}`);
    }
    expect(redactOutboundText(`{"url":"https://example.com","tel":"${number}"}`)).toBe(`{"url":"https://example.com","tel":"${M}"}`);
  });

  it('번호를 함께 적어도 이름이 붙은 값은 저장할 때와 같이 가린다', () => {
    const [first, second] = [['a8f3kd92', 'mmx01q'].join(''), ['Zebra', 'Kilo', '9931x'].join('-')];
    for (const number of [['02', '24681357'].join(' '), ['02', '2468', '1357'].join('  '), ['010', '2468', '1357'].join('  -  '), ['+82', '70', '2468', '1357'].join(' ')]) {
      for (const text of [`비밀번호: ${first},${number},홍길동`, `password=${first}|${number}:pass: "${second}"`, `token: ${first} ${number} 비밀번호는 ${second} 입니다`]) {
        const { texts: [together = ''], restore } = redactTogether([text]);
        for (const masked of [redactText(text), redactOutboundText(text), together, JSON.stringify(redactOutboundStructured({ note: text }))]) {
          expect(masked).not.toContain(first);
          expect(masked).not.toContain(second);
        }
        expect(restore(together)).toBe(text);
      }
    }
    const listed = `비밀번호 ${first};https://u:${['02) 070', '2468', '1357'].join('-')}`;
    expect(redactOutboundText(listed)).not.toContain(first);
  });

  it('저장할 때 쓰는 규칙의 결과에 이어서 쓴다', () => {
    const text = 'DB_PASSWORD=Kx7mQ2vLp9RtW4 담당 kim@example.com 010-2468-1357 010-24681357';
    expect(redactOutboundText(text)).toBe(redactText(text).replace('010-24681357', M));
  });

  it('번호처럼 읽히는 글이 이어지다가 다른 글자로 끝나도 길이에 비례해 끝난다', () => {
    for (const unit of [['0224681357', 'a'], ['02 246 1357', 'f'], ['010/2468/'], ['a0'], ['02246'], ['www.a/'], ['IMG_0224681357'], ['toolu_01a0224681357']].map((parts) => parts.join(''))) {
      for (const end of ['z', '_']) {
        const text = unit.repeat(Math.ceil(150_000 / unit.length)) + end;
        const started = performance.now();
        redactOutboundText(text);
        expect(performance.now() - started).toBeLessThan(3_000);
      }
    }
  }, 60_000);

  it('긴 글도 길이에 비례해 끝난다', () => {
    for (const unit of ['010-', '0', '02)', '+82 ', 'a1', '010 2468 ', '주문 번호 ', '0a-', '01024681357 ', '1.', '1.010-2468-', '900101-', '82.', '1.900101 - ', '02 2030 ', 'dec 02 ', '2026. 12. ', '\n  02) 2024 ']) {
      const text = unit.repeat(Math.ceil(400_000 / unit.length));
      const started = performance.now();
      redactOutboundText(text);
      expect(performance.now() - started).toBeLessThan(3_000);
    }
  }, 30_000);

  it.each(['  ', '/', '02  246  ', '010/2468/', '0222461357 ', '02246-', 'https://a/0222461357/', '０', '０２　　', '０１０／２４６８／', '01) 2024 2025, '])('%j 가 이어지는 글도 길이에 비례해 끝난다', (unit) => {
    const text = unit.repeat(Math.ceil(400_000 / unit.length));
    const started = performance.now();
    redactOutboundText(text);
    expect(performance.now() - started).toBeLessThan(3_000);
  }, 30_000);
});

describe('redactOutboundStructured', () => {
  it('칸의 이름과 안쪽 글, 식별자 칸까지 보고 모양과 순서는 그대로 둔다', () => {
    expect(redactOutboundStructured({
      call_id: 'Call_01024681357_2026', file_id: 'scan_900101-1234567', steps: ['02-246-1357 로 건다', { '010-24681357_a': 1, '010-13572468_a': 2 }], password: 'Kx7mQ2vLp9RtW4', count: 3, none: null,
    })).toEqual({
      call_id: `Call_${M}_2026`, file_id: `scan_${R}`, steps: [`${M} 로 건다`, { [`${M}_a`]: 1, [`${M}_a#1`]: 2 }], password: '[REDACTED:PASSWORD]', count: 3, none: null,
    });
  });

  it('식별자 칸과 칸의 이름에서도 번호의 자리만 가린다', () => {
    const number = ['02', '2468', '1357'].join('/');
    expect(redactOutboundStructured({ call_id: `tel_${number}`, [`${number}_a`]: 1 })).toEqual({ call_id: `tel_${M}`, [`${M}_a`]: 1 });
  });
});
