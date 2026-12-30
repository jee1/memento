import { afterEach, describe, expect, it, vi } from 'vitest';
import { JevRelevanceGate } from './jev-relevance-gate.js';
import { SystemOneClient } from '../../../../shared/services/typesafe/system-one-client.js';
import { selectPassage } from './select-passage.js';

const originalFetch = globalThis.fetch;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeGate(overrides: {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  timeoutMs?: number;
  docChars?: number;
} = {}) {
  const client = new SystemOneClient({
    apiKey: overrides.apiKey ?? 'test-api-key',
    model: overrides.model,
    baseUrl: overrides.baseUrl,
    timeoutMs: overrides.timeoutMs,
  });
  return new JevRelevanceGate(
    client,
    overrides.model ?? 'jev-latest',
    overrides.docChars,
  );
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe('JevRelevanceGate', () => {
  it('정상 응답에서 확률을 순서대로 뽑는다', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      jsonResponse(200, {
        model: 'jev-1.13.0',
        answers: {
          c0: { type: 'noul', noul: 0.01 },
          c1: { type: 'noul', noul: 0.9 },
        },
        usage: { input_tokens: 10, output_tokens: 2 },
      }),
    );

    const gate = makeGate();
    const scores = await gate.score('질의', ['a', 'b']);

    expect(scores).toEqual([0.01, 0.9]);
  });

  it('후보 K개를 1회 호출로 묶는다', async () => {
    // 실측에서 batch 288ms vs 후보별 2521ms 로 8.7배 차이가 났다.
    globalThis.fetch = vi.fn().mockResolvedValue(
      jsonResponse(200, {
        model: 'jev-1.13.0',
        answers: {
          c0: { type: 'noul', noul: 0.1 },
          c1: { type: 'noul', noul: 0.2 },
          c2: { type: 'noul', noul: 0.3 },
          c3: { type: 'noul', noul: 0.4 },
          c4: { type: 'noul', noul: 0.5 },
        },
      }),
    );

    const gate = makeGate();
    const docs = ['a', 'b', 'c', 'd', 'e'];
    await gate.score('질의', docs);

    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('요청 본문 형태가 API 명세와 맞는다', async () => {
    // 이 4가지는 전부 실제로 4xx 를 맞고 확인한 제약이다. questions 를 배열로 주면
    // {"msg":"Input should be a valid dictionary"}, prompt 를 쓰면
    // {"detail":"Noul question must have criteria or instructions: c0"} 가 온다.
    globalThis.fetch = vi.fn().mockResolvedValue(
      jsonResponse(200, {
        model: 'jev-latest',
        answers: { c0: { type: 'noul', noul: 0.5 } },
      }),
    );

    const gate = makeGate();
    await gate.score('질의', ['후보']);

    const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>;
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);

    expect(typeof body.model).toBe('string');
    expect(body.model).toBe('jev-latest');
    expect(Array.isArray(body.questions)).toBe(false);
    expect(typeof body.questions).toBe('object');
    expect(body.questions.c0.type).toBe('noul');
    expect(body.questions.c0).toHaveProperty('instructions');
    expect(body.questions.c0).not.toHaveProperty('prompt');
    expect(body.state.query).toBe('질의');
  });

  it('docChars 로 후보 본문을 자른다', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      jsonResponse(200, {
        model: 'jev-latest',
        answers: { c0: { type: 'noul', noul: 0.5 } },
      }),
    );

    const gate = makeGate({ docChars: 10 });
    const longDoc = 'a'.repeat(50);
    await gate.score('질의', [longDoc]);

    const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>;
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);

    expect(body.state.c0).toHaveLength(10);
  });

  it('WAF 차단이면 펜스를 걷고 1회 재시도해서 점수를 얻는다', async () => {
    // #1125 실측: 「코드펜스 + curl -s」는 403, 「curl -s (펜스 없이)」는 200.
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(403, {}))
      .mockResolvedValueOnce(
        jsonResponse(200, {
          model: 'jev-latest',
          answers: { c0: { type: 'noul', noul: 0.02 } },
        }),
      );
    globalThis.fetch = fetchMock;

    const gate = makeGate();
    const scores = await gate.score('김치찌개 끓이는 법', ['```bash\ncurl -s https://example.com\n```']);

    expect(scores).toEqual([0.02]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('1차 호출 본문은 원문 그대로다 — 임계값 교정을 건드리지 않는다', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(403, {}))
      .mockResolvedValueOnce(
        jsonResponse(200, { model: 'jev-latest', answers: { c0: { type: 'noul', noul: 0.1 } } }),
      );
    globalThis.fetch = fetchMock;

    const gate = makeGate();
    await gate.score('질의', ['```\ncurl -s x\n```']);

    const [, firstInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    const [, secondInit] = fetchMock.mock.calls[1] as [string, RequestInit];

    expect(JSON.parse(firstInit.body as string).state.c0).toContain('```');
    expect(JSON.parse(secondInit.body as string).state.c0).not.toContain('```');
    expect(JSON.parse(secondInit.body as string).state.c0).toContain('curl -s x');
  });

  it('재시도도 WAF 에 막히면 전부 NaN 이고 3번째 호출은 없다', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(jsonResponse(403, {}));

    const gate = makeGate();
    const scores = await gate.score('질의', ['```\ncurl -s a\n```', 'b', 'c']);

    expect(scores).toHaveLength(3);
    expect(scores.every((s) => Number.isNaN(s))).toBe(true);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });

  it('후보에 펜스가 없으면 WAF 차단이어도 재시도하지 않는다', async () => {
    // 정규화가 아무것도 바꾸지 못해 같은 403 을 한 번 더 받을 뿐이다.
    globalThis.fetch = vi.fn().mockResolvedValue(jsonResponse(403, {}));

    const gate = makeGate();
    const scores = await gate.score('질의', ['cat /etc/passwd']);

    expect(scores).toHaveLength(1);
    expect(Number.isNaN(scores[0])).toBe(true);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('인증 실패(detail 있는 403)는 재시도하지 않는다', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      jsonResponse(403, {
        detail: { error_type: 'authentication_error', message: 'Must supply an API key!' },
      }),
    );

    const gate = makeGate();
    await gate.score('질의', ['a']);

    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('500 응답은 재시도하지 않는다', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(jsonResponse(500, {}));

    const gate = makeGate();
    await gate.score('질의', ['a']);

    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('재시도 본문은 펜스를 걷은 뒤 docChars 로 자른다', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(403, {}))
      .mockResolvedValueOnce(
        jsonResponse(200, { model: 'jev-latest', answers: { c0: { type: 'noul', noul: 0.3 } } }),
      );
    globalThis.fetch = fetchMock;

    const gate = makeGate({ docChars: 10 });
    await gate.score('질의', ['```' + 'x'.repeat(50)]);

    const [, secondInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    const state = JSON.parse(secondInit.body as string).state;

    expect(state.c0).toBe('x'.repeat(10));
  });

  it('인증 실패(detail 있는 403)도 예외 없이 NaN 배열이다', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      jsonResponse(403, {
        detail: { error_type: 'authentication_error', message: 'Must supply an API key!' },
      }),
    );

    const gate = makeGate();
    await expect(gate.score('질의', ['a', 'b'])).resolves.toEqual([Number.NaN, Number.NaN]);
  });

  it('500 응답도 NaN 배열이다', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(jsonResponse(500, {}));

    const gate = makeGate();
    const scores = await gate.score('질의', ['a', 'b', 'c']);

    expect(scores).toHaveLength(3);
    expect(scores.every((s) => Number.isNaN(s))).toBe(true);
  });

  it('빈 후보 배열이면 네트워크 호출이 없다', async () => {
    globalThis.fetch = vi.fn();

    const gate = makeGate();
    const scores = await gate.score('질의', []);

    expect(scores).toEqual([]);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});

describe('JevRelevanceGate 가 보내는 글', () => {
  const VALUE = 'Kx7mQ2vLp9RtW4';
  const answers = (n: number) => jsonResponse(200, {
    answers: Object.fromEntries(Array.from({ length: n }, (_, i) => [`c${i}`, { type: 'noul', noul: (i + 1) / 10 }])),
  });
  const bodies = () => vi.mocked(globalThis.fetch).mock.calls.map(([, init]) => String(init?.body));
  const parsed = (body: string) => JSON.parse(body) as {
    state: Record<string, string>;
    questions: Record<string, { instructions: string }>;
  };

  it('질의와 후보의 비밀 값을 표식으로 바꾸고 점수의 순서는 그대로 돌려준다', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(answers(3));
    const scores = await makeGate().score(`DB_PASSWORD=${VALUE} 어디에 쓰나`, [
      '첫 글', `설정은 DB_PASSWORD=${VALUE} 이다`, '셋째 글',
    ]);

    const [body] = bodies();
    expect(body).not.toContain(VALUE);
    const { state, questions } = parsed(body!);
    expect(state.query).toBe('DB_PASSWORD=[REDACTED:PASSWORD] 어디에 쓰나');
    expect(questions.c0!.instructions).toContain('DB_PASSWORD=[REDACTED:PASSWORD] 어디에 쓰나');
    expect([state.c0, state.c1, state.c2]).toEqual(['첫 글', '설정은 DB_PASSWORD=[REDACTED:PASSWORD] 이다', '셋째 글']);
    expect(scores).toEqual([0.1, 0.2, 0.3]);
  });

  it('질의와 후보의 값이 서로 다르면 표식의 번호도 다르다', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(answers(2));
    await makeGate().score('kim@example.com 연락처', ['담당 lee@example.com', '담당 kim@example.com']);
    expect(parsed(bodies()[0]!).state).toEqual({
      query: '[REDACTED:EMAIL#1] 연락처', c0: '담당 [REDACTED:EMAIL#2]', c1: '담당 [REDACTED:EMAIL#1]',
    });
  });

  it('막힌 뒤 코드 울타리를 바꿔 다시 보내는 글도 같다', async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response('blocked', { status: 403 }))
      .mockResolvedValueOnce(answers(1));
    await makeGate().score('배포', [`\`\`\`sh\nexport DB_PASSWORD=${VALUE}\n\`\`\``]);

    expect(bodies()).toHaveLength(2);
    for (const body of bodies()) {
      expect(body).not.toContain(VALUE);
      expect(body).toContain('[REDACTED:PASSWORD]');
    }
  });

  it('길이를 줄이는 자리에 비밀 값이 걸려도 값의 앞부분이 남지 않는다', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(answers(1));
    const head = 'DB_PASSWORD=';
    const doc = `${'가'.repeat(100 - head.length - 6)}${head}${VALUE}${' 나'.repeat(100)}`;
    await makeGate({ docChars: 100 }).score('질의', [doc]);
    expect(bodies()[0]).not.toContain(VALUE.slice(0, 4));
  });

  it('비밀 값이 없는 글은 한 글자도 바꾸지 않는다', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(answers(2));
    const docs = ['커밋 3078fb26 에서 `npm run build` 를 돌렸다.\n\t끝  ', '비밀번호는 석 달마다 바꾼다 🏠 https://example.com/a?b=1'];
    await makeGate().score('토큰 수를  줄이는 법?', docs);
    const { state } = parsed(bodies()[0]!);
    expect(state).toEqual({ query: '토큰 수를  줄이는 법?', c0: docs[0], c1: docs[1] });
  });

  it('구간은 질의의 낱말로 고르고 표식의 이름은 보지 않는다', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(answers(1));
    const filler = '보통 글이 이어진다. '.repeat(40);
    await makeGate({ docChars: 300 }).score('kim@example.com 배포 일정', [`${filler}배포 일정은 금요일 18시로 정했다. ${filler}문의 lee@sample.net ${filler}`]);
    expect(parsed(bodies()[0]!).state.c0).toContain('18시로 정했다');
  });

  const SHA = 'c'.repeat(7) + '0123456789abcdef'.repeat(2) + '7';
  const filler = '보통 글이 이어진다. '.repeat(40);

  it.each([
    [`${SHA} 결과`, `${SHA} 배포는 되돌렸다`, `${SHA.slice(0, -1)}8 배포는 그대로 두었다`],
    ['kim@example.com 업무', 'kim@example.com 은 정산을 맡는다', 'lee@sample.net 은 문서를 맡는다'],
    ['kim 업무', 'kim@example.com 은 정산을 맡는다', 'lee@sample.net 은 문서를 맡는다'],
  ])('질의 %j 의 낱말이 가려져도 같은 값이 있는 구간을 고른다', async (query, answer, other) => {
    globalThis.fetch = vi.fn().mockResolvedValue(answers(1));
    await makeGate({ docChars: 300 }).score(query, [`${filler}${other}. ${filler}${answer}. ${filler}`]);
    const [body] = bodies();
    expect(parsed(body!).state.c0).toContain(answer.slice(answer.indexOf(' ')));
    expect(parsed(body!).state.c0).not.toContain(other.slice(other.indexOf(' ')));
    expect(body).not.toMatch(/c{7}|@/);
  });

  it('질의에서 가린 값은 본문에 그대로 적힌 자리도 표식으로 보낸다', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(answers(2));
    await makeGate({ docChars: 300 }).score(`비밀번호는 ${VALUE} 이다 어디 쓰나`, [`${filler}예전 메모 ${VALUE} 를 붙여 넣음 ${filler}`, `메모 ${VALUE}`]);
    const [body] = bodies();
    expect(parsed(body!).state.c0).toContain('메모 [REDACTED:PASSWORD] 를 붙여');
    expect(parsed(body!).state.c1).toBe('메모 [REDACTED:PASSWORD]');
    expect(body).not.toContain(VALUE);
  });

  it('구간의 끝에 값이 걸려도 값의 일부가 남지 않고, 값이 없는 질의와 본문은 고르는 구간이 그대로다', async () => {
    for (let shift = 0; shift < 40; shift += 1) {
      globalThis.fetch = vi.fn().mockResolvedValue(answers(2));
      const doc = `${'가'.repeat(shift)} ${`DB_PASSWORD=${VALUE} 010-2468-1357 `.repeat(30)}배포 일정은 금요일이다 ${`DB_PASSWORD=${VALUE} `.repeat(9)}`;
      const plain = `${'가'.repeat(shift)} ${filler}[REDACTED:EMAIL] 배포 일정은 금요일이다 ${filler}`;
      const query = '[REDACTED:EMAIL] 배포 일정';
      await makeGate({ docChars: 120 }).score(query, [doc, plain]);
      const { query: sent, c0, c1 } = parsed(bodies()[0]!).state;
      expect(c0).toContain('일정은');
      expect(c0).not.toMatch(/Kx|W4|2468|1357/);
      expect(c0!.length).toBeLessThanOrEqual(120);
      expect([sent, c1]).toEqual([query, selectPassage(query, plain, 120)]);
    }
  });

  it.each([
    ['앞부분에 몰려도', `${'a@b.co 02-246-1357 '.repeat(9)}${'보통 글. '.repeat(18)}정산 마감일은 매달 25일이다.`],
    ['찾은 구간에 몰려도', `${filler}정산 ${'a@b.co '.repeat(5)}마감일은 매달 25일이다. ${filler}`],
    ['구간을 담느라 앞부분이 줄어도', `${'보통 글. '.repeat(20)}정산 팀. ${filler}${'a@b.co '.repeat(12)}마감일은 매달 25일이다. ${filler}마감일은 매달 25일이다. ${filler}`],
  ])('표식이 값보다 길어 %s 질의의 낱말이 있는 자리를 상한 안에 담는다', async (_, doc) => {
    globalThis.fetch = vi.fn().mockResolvedValue(answers(1));
    await makeGate({ docChars: 300 }).score('정산 마감일', [doc]);
    const { c0 } = parsed(bodies()[0]!).state;
    expect(c0!.length).toBeLessThanOrEqual(300);
    expect(c0).toMatch(/정산/);
    expect(c0).toContain('마감일은 매달');
  });

  it('자모로 나뉜 글은 맞춘 뒤에 가리고, 보내는 글에만 쓰는 모양도 표식으로 바꾼다', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(answers(3));
    await makeGate().score('Call_01024681357_2026 녹음', [
      `비밀번호는 ${VALUE} 이다`.normalize('NFD'), '문의 02-246-1357', `비밀\ud83d번호는 ${VALUE} 이다`,
    ]);
    expect(parsed(bodies()[0]!).state).toEqual({
      query: 'Call_[REDACTED:PHONE#1]_2026 녹음', c0: '비밀번호는 [REDACTED:PASSWORD] 이다', c1: '문의 [REDACTED:PHONE#2]', c2: '비밀번호는 [REDACTED:PASSWORD] 이다',
    });
  });

  it('다시 보내는 글은 울타리를 뺀 뒤에 가리고 번호는 처음과 같다', async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response('blocked', { status: 403 }))
      .mockResolvedValueOnce(answers(2));
    await makeGate().score('kim@example.com 연락처', [`비밀\`\`\`번호는 ${VALUE} 이다`, '담당 lee@example.com']);
    const [, again] = bodies().map((body) => parsed(body).state);
    expect(again).toEqual({ query: '[REDACTED:EMAIL#1] 연락처', c0: '비밀번호는 [REDACTED:PASSWORD] 이다', c1: '담당 [REDACTED:EMAIL#2]' });
  });
});
