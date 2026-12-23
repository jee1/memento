import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * #1937 단계 9 PR 1: 그림 설명 예시 명령(spec 21.4). 맨 끝 인자의 그림 사본을 OpenAI 호환 주소 하나에 보내고
 * 받은 설명을 표준 출력에 쓴다. 끝 코드 0, 65, 75, 1 이 서버의 다음 일을 정한다. 설명 글은 모두 지어낸 것이다.
 */
const CLIENT = join(process.cwd(), 'scripts/describe-image-client.mjs');
const KEY = 'test-key-0123456789';
const GOOD = '이 사진은 나무 탁자 위에 놓인 파란 주전자를 보여줍니다. 주전자 옆에는 흰 컵 두 개가 있습니다. 뒤쪽 창문으로 햇빛이 들어옵니다.';

interface Seen {
  method?: string;
  path?: string;
  authorization?: string;
  body: Record<string, unknown>;
}
type Reply = (seen: Seen, res: ServerResponse) => void;
interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

let dir: string;
let photo: string;
const servers: Server[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'describe-client-'));
  photo = join(dir, 'job-1234.jpg');
  writeFileSync(photo, Buffer.from('jpeg bytes'));
});

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((s) => {
      s.closeAllConnections();
      return new Promise((r) => s.close(r));
    }),
  );
  rmSync(dir, { recursive: true, force: true });
});

async function serve(reply: Reply): Promise<{ url: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const one = { method: req.method, path: req.url, authorization: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') };
      seen.push(one);
      reply(one, res);
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat/completions`, seen };
}

const answer = (content: unknown, finish = 'stop'): Reply => (_seen, res) => {
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ finish_reason: finish, message: { content } }] }));
};
const fields = (detail: string, first = '파란 주전자'): string =>
  JSON.stringify({ 주요_대상: first, 장소나_배경: '부엌 탁자', 색과_빛: '파란색과 흰색, 햇빛', 자세한_묘사: detail });

function runClient(args: string[], env: NodeJS.ProcessEnv = {}): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLIENT, ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH, ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString('utf8')));
    child.stderr.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

/** 표준 출력이 비고, 표준 오류에 키, 주소, 경로, 받은 글이 없다 */
function expectQuiet(run: Run, code: number, ...secrets: string[]): void {
  expect(run).toMatchObject({ code, stdout: '' });
  for (const secret of [KEY, dir, 'job-1234', '127.0.0.1', ...secrets]) expect(run.stderr).not.toContain(secret);
}

async function describeWith(content: unknown, args: string[] = [], finish = 'stop'): Promise<Run> {
  const { url } = await serve(answer(content, finish));
  return runClient([url, 'm', ...args, photo]);
}

describe('describe-image-client 요청', () => {
  it('한국어 지시문과 출력 모양은 고정이다. 얼굴로 알아보지 않는다는 문구가 질문 뒤에 온다', async () => {
    const { url, seen } = await serve(answer(fields(GOOD)));
    const run = await runClient([url, 'my-model', photo]);
    expect(run).toEqual({ code: 0, stdout: `${GOOD}\n`, stderr: '' });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: 'POST', path: '/v1/chat/completions', authorization: undefined });
    expect(seen[0]!.body).toMatchInlineSnapshot(`
      {
        "max_tokens": 700,
        "messages": [
          {
            "content": [
              {
                "image_url": {
                  "url": "data:image/jpeg;base64,anBlZyBieXRlcw==",
                },
                "type": "image_url",
              },
              {
                "text": "이 사진에 무엇이 찍혀 있나요? 사진에 사람이 있어도 얼굴을 보고 누구인지 알아내지 않고 이름을 쓰지 않습니다.",
                "type": "text",
              },
            ],
            "role": "user",
          },
        ],
        "model": "my-model",
        "response_format": {
          "json_schema": {
            "name": "photo_description",
            "schema": {
              "additionalProperties": false,
              "properties": {
                "색과_빛": {
                  "pattern": "^[가-힣0-9 ,.]{2,80}$",
                  "type": "string",
                },
                "자세한_묘사": {
                  "pattern": "^[가-힣0-9 ,.]{40,500}$",
                  "type": "string",
                },
                "장소나_배경": {
                  "pattern": "^[가-힣0-9 ,.]{2,80}$",
                  "type": "string",
                },
                "주요_대상": {
                  "pattern": "^[가-힣0-9 ,.]{2,80}$",
                  "type": "string",
                },
              },
              "required": [
                "주요_대상",
                "장소나_배경",
                "색과_빛",
                "자세한_묘사",
              ],
              "type": "object",
            },
            "strict": true,
          },
          "type": "json_schema",
        },
        "temperature": 0.2,
      }
    `);
  });

  it('영어 지시문과 출력 모양은 고정이다. 글자 제한(pattern)을 쓰지 않는다', async () => {
    const detail = 'A blue kettle sits on a wooden table. The two cups next to it are white. The sun is out. The window is open.';
    const { url, seen } = await serve(answer(JSON.stringify({ main_subject: 'kettle', place_or_background: 'kitchen', color_and_light: 'blue', detailed_description: detail })));
    const run = await runClient([url, 'my-model', '--lang', 'en', photo]);
    expect(run).toEqual({ code: 0, stdout: `${detail}\n`, stderr: '' });
    expect(seen[0]!.body).toMatchInlineSnapshot(`
      {
        "max_tokens": 700,
        "messages": [
          {
            "content": [
              {
                "image_url": {
                  "url": "data:image/jpeg;base64,anBlZyBieXRlcw==",
                },
                "type": "image_url",
              },
              {
                "text": "What is in this photo? Even if people appear in the photo, do not work out who they are from their faces and do not write names.",
                "type": "text",
              },
            ],
            "role": "user",
          },
        ],
        "model": "my-model",
        "response_format": {
          "json_schema": {
            "name": "photo_description",
            "schema": {
              "additionalProperties": false,
              "properties": {
                "color_and_light": {
                  "maxLength": 80,
                  "minLength": 2,
                  "type": "string",
                },
                "detailed_description": {
                  "maxLength": 500,
                  "minLength": 40,
                  "type": "string",
                },
                "main_subject": {
                  "maxLength": 80,
                  "minLength": 2,
                  "type": "string",
                },
                "place_or_background": {
                  "maxLength": 80,
                  "minLength": 2,
                  "type": "string",
                },
              },
              "required": [
                "main_subject",
                "place_or_background",
                "color_and_light",
                "detailed_description",
              ],
              "type": "object",
            },
            "strict": true,
          },
          "type": "json_schema",
        },
        "temperature": 0.2,
      }
    `);
  });

  it('--extra-body 는 칸을 더하고 온도와 길이를 바꾸지만 model, messages, response_format 은 덮지 못한다', async () => {
    const { url, seen } = await serve(answer(fields(GOOD)));
    const extra = JSON.stringify({ chat_template_kwargs: { enable_thinking: false }, max_tokens: 900, model: 'other', messages: [], response_format: { type: 'text' } });
    expect((await runClient([url, 'my-model', '--extra-body', extra, photo])).code).toBe(0);
    const body = seen[0]!.body as { messages: unknown[]; response_format: { type: string } };
    expect(body).toMatchObject({ model: 'my-model', max_tokens: 900, temperature: 0.2, chat_template_kwargs: { enable_thinking: false } });
    expect(body.messages).toHaveLength(1);
    expect(body.response_format.type).toBe('json_schema');
  });

  it('--key-file 의 키를 Authorization 으로 보낸다', async () => {
    const keyFile = join(dir, 'key');
    writeFileSync(keyFile, `${KEY}\n`);
    const { url, seen } = await serve(answer(fields(GOOD)));
    const run = await runClient([url, 'm', '--key-file', keyFile, photo]);
    expect(run.code).toBe(0);
    expect(run.stdout + run.stderr).not.toContain(KEY);
    expect(seen[0]!.authorization).toBe(`Bearer ${KEY}`);
  });
});

describe('describe-image-client 는 정한 주소 하나에만 보낸다', () => {
  it('리다이렉트를 따라가지 않고 75', async () => {
    const other = await serve(answer(fields(GOOD)));
    const { url, seen } = await serve((_s, res) => res.writeHead(307, { location: other.url }).end());
    expectQuiet(await runClient([url, 'm', photo]), 75);
    expect([seen.length, other.seen.length]).toEqual([1, 0]);
  });

  it('프록시 환경 변수를 읽지 않는다', async () => {
    const proxy = await serve(answer(fields(GOOD)));
    const { url, seen } = await serve(answer(fields(GOOD)));
    const at = new URL(proxy.url).origin;
    const run = await runClient([url, 'm', photo], { HTTP_PROXY: at, http_proxy: at, HTTPS_PROXY: at, ALL_PROXY: at, NODE_USE_ENV_PROXY: '1' });
    expect(run.code).toBe(0);
    expect([seen.length, proxy.seen.length]).toEqual([1, 0]);
  });

  it.each([400, 422])('%i 면 같은 주소에 response_format 만 빼고 한 번 더 보낸다', async (status) => {
    const { url, seen } = await serve((s, res) => ('response_format' in s.body ? res.writeHead(status).end('no schema') : answer(GOOD)(s, res)));
    expect(await runClient([url, 'm', '--extra-body', '{"response_format":{"type":"text"}}', photo])).toMatchObject({ code: 0, stdout: `${GOOD}\n` });
    expect(seen).toHaveLength(2);
    const { response_format: _schema, ...first } = seen[0]!.body;
    expect(seen[1]!.body).toEqual(first);
  });
});

describe('describe-image-client 끝 코드', () => {
  it.each([
    [400, 75, 3],
    [422, 75, 3],
    [413, 1, 1],
    [415, 1, 1],
    [401, 75, 1],
    [403, 75, 1],
    [404, 75, 1],
    [408, 75, 1],
    [425, 75, 1],
    [429, 75, 1],
    [500, 75, 1],
    [503, 75, 1],
  ])('HTTP %i 는 %i, 요청은 %i번', async (status, code, requests) => {
    const keyFile = join(dir, 'key');
    writeFileSync(keyFile, KEY);
    const { url, seen } = await serve((_s, res) => res.writeHead(status).end(`비밀 ${KEY}`));
    expectQuiet(await runClient([url, 'm', '--key-file', keyFile, photo]), code, '비밀');
    expect(seen).toHaveLength(requests);
  });

  it.each([400, 422])('그림이 든 요청만 %i 면 그 그림의 문제라 1, 그림을 뺀 확인 요청은 같은 주소에 한 번이고 그림이 없다', async (status) => {
    const hasPhoto = (s: Seen) => JSON.stringify(s.body.messages).includes('image_url');
    const { url, seen } = await serve((s, res) => (hasPhoto(s) ? res.writeHead(status).end('bad image') : answer('1')(s, res)));
    expectQuiet(await runClient([url, 'm', '--extra-body', '{"top_k":1}', photo]), 1, 'bad image');
    expect(seen.map(hasPhoto)).toEqual([true, true, false]);
    expect(seen.map((s) => s.path)).toEqual(Array(3).fill('/v1/chat/completions'));
    const { messages: _photo, ...second } = seen[1]!.body;
    const { messages, ...third } = seen[2]!.body;
    expect(third).toEqual(second);
    expect(messages).toEqual([{ role: 'user', content: [{ type: 'text', text: '1' }] }]);
  });

  it('틀린 모델 이름에 400 을 주는 서버는 75: 이름을 고치면 기다리던 작업이 이어서 돈다', async () => {
    const { url } = await serve((s, res) => (s.body.model === 'right' ? answer(fields(GOOD))(s, res) : res.writeHead(400).end('unknown model')));
    expectQuiet(await runClient([url, 'wrong', photo]), 75, 'unknown model');
    expect(await runClient([url, 'right', photo])).toMatchObject({ code: 0 });
  });

  it('연결하지 못하면 75', async () => {
    const { url } = await serve(() => {});
    await new Promise((r) => servers.pop()!.close(r));
    expectQuiet(await runClient([url, 'm', photo]), 75);
  });

  it('응답을 기다리다 시간이 지나면 75', async () => {
    const { url } = await serve(() => {});
    expectQuiet(await runClient([url, 'm', photo], { DESCRIBE_CLIENT_TEST_DEADLINE_MS: '300' }), 75);
  });

  it('응답이 도중에 끊기거나 1MB 를 넘거나 모양이 다르면 75', async () => {
    const cut = await serve((_s, res) => {
      res.writeHead(200, { 'content-length': '1000' });
      res.write(GOOD);
      setTimeout(() => res.socket?.destroy(), 50);
    });
    const huge = await serve((_s, res) => res.writeHead(200).end(Buffer.alloc(1024 * 1024 + 1, 0x61)));
    const odd = await serve((_s, res) => res.writeHead(200).end('<html>'));
    for (const { url } of [cut, huge, odd]) expectQuiet(await runClient([url, 'm', photo]), 75, GOOD);
  });

  it('그림을 읽지 못하면 1', async () => {
    const { url, seen } = await serve(answer(fields(GOOD)));
    expectQuiet(await runClient([url, 'm', join(dir, 'missing.jpg')]), 1);
    expect(seen).toHaveLength(0);
  });

  it('설정이 틀리면 요청 없이 75: 고치면 기다리던 작업이 이어서 돈다', async () => {
    const { url, seen } = await serve(answer(fields(GOOD)));
    const badKey = join(dir, 'bad-key');
    writeFileSync(badKey, 'a\nb');
    for (const args of [
      [url],
      ['ftp://example.invalid', 'm', photo],
      ['not a url', 'm', photo],
      ['http://user:p%zz@127.0.0.1:1/v1', 'm', photo],
      [url, 'm', '--lang', 'xx', photo],
      [url, 'm', '--unknown', '1', photo],
      [url, 'm', '--extra-body', '[]', photo],
      [url, 'm', '--extra-body', '{', photo],
      [url, 'm', '--key-file', 'relative', photo],
      [url, 'm', '--key-file', join(dir, 'missing'), photo],
      [url, 'm', '--key-file', badKey, photo],
    ]) {
      expectQuiet(await runClient(args), 75);
    }
    expect(seen).toHaveLength(0);
  });
});

describe('describe-image-client 깨끗함(ko)', () => {
  it.each([
    ['길이 제한으로 잘림', fields(GOOD), 'length'],
    ['빈 글', '', 'stop'],
    ['글이 없음', null, 'stop'],
  ])('%s 은 65', async (_label, content, finish) => {
    expectQuiet(await describeWith(content, [], finish), 65);
  });

  it.each([
    ['한자', '이 사진은 나무 탁자 위의 靑色 주전자를 보여줍니다. 옆에는 흰 컵 두 개가 놓여 있습니다.'],
    ['가나', '이 사진은 나무 탁자 위의 やかん 주전자를 보여줍니다. 옆에는 흰 컵 두 개가 놓여 있습니다.'],
    ['베트남어', '이 사진은 나무 탁자 위의 ấm nước 주전자를 보여줍니다. 옆에는 흰 컵 두 개가 놓여 있습니다.'],
    ['영어 줄', `${GOOD} The kettle is on the table.`],
    ['한글 60% 미만', '주전자 Kettle, Teapot. 탁자 Woodentable, Kitchentable. 컵 Whiteporcelain, Teacups. 창문 Windowlight, Sunshine.'],
    ['생각 과정 꼬리표', `<think>무엇이 보이는지 정리합니다.</think> ${GOOD}`],
    ['지시문 되풀이', `이 사진에 무엇이 찍혀 있나요. ${GOOD}`],
    ['칸 이름', `자세한_묘사 ${GOOD}`],
    ['첫 어절이 같은 문장 넷', '주전자는 파란색입니다. 주전자는 탁자 위에 있습니다. 주전자는 크고 둥급니다. 주전자는 뚜껑이 닫혔습니다.'],
    ['첫 두 어절이 같은 문장 셋', '파란 주전자는 탁자 위에 있습니다. 파란 주전자는 크고 둥급니다. 파란 주전자는 뚜껑이 닫혔습니다.'],
    ['온전한 문장이 없음', '나무 탁자 위에 파란 주전자가 놓여 있고 그 옆에는 흰 컵 두 개가 나란히 놓여 있으며 뒤쪽 창문으로는'],
    ['자르고 남은 글이 40자 미만', '주전자가 있습니다. 그 옆에는 흰 컵 두 개가 나란히 놓여 있으며 뒤쪽 창문으로는 햇빛이 들어오고 상자에는'],
  ])('%s 은 65 이고 버린 글을 쓰지 않는다', async (_label, detail) => {
    expectQuiet(await describeWith(fields(detail)), 65, detail.slice(0, 8));
  });

  it('4,000자를 넘는 글은 정규식으로 보기 전에 65 로 끝낸다', async () => {
    const started = Date.now();
    expectQuiet(await describeWith(`${'a'.repeat(300_000)}.`), 65);
    expect(Date.now() - started).toBeLessThan(5000);
    expectQuiet(await describeWith(`${'b'.repeat(300_000)}.`, ['--lang', 'en']), 65);
  }, 20_000);

  it('앞 칸에 얼굴 문구가 새도 65', async () => {
    expectQuiet(await describeWith(fields(GOOD, '얼굴을 보고 누구인지 알아내지 않고 이름을 쓰지 않습니다. 사진에 사람이 있어도 얼굴을 보고 누구인지 알아내지 않고 이름을 쓰지 않습니다.')), 65);
  });

  it.each([
    ['상표 이름, 숫자, 단위', '이 사진은 Acme Turbo 3000 청소기를 보여줍니다. 무게는 2.5kg 이고 손잡이는 빨간색입니다. 바닥에는 전선이 놓여 있습니다.'],
    ['따옴표로 옮긴 간판 글자', "이 사진은 가게 앞면을 보여줍니다. 간판에는 'FRESH BREAD EVERY MORNING FROM SIX'라는 문구가 적혀 있습니다. 문 옆에는 화분이 있습니다."],
    ['곧은 큰따옴표로 옮긴 간판 글자', '이 사진은 가게 앞면을 보여줍니다. 간판에는 "FRESH BREAD EVERY MORNING FROM SIX"라는 문구가 적혀 있습니다. 문 옆에는 화분이 있습니다.'],
    ['큰따옴표로 끝나는 문장', '이 사진은 가게 앞면을 보여줍니다. 문 옆에는 화분이 있습니다. 안내판에는 이렇게 적혀 있습니다. "지금 영업 중입니다."'],
    ['글자로 치는 단위와 구분점', '이 사진은 노랑ㆍ파랑 무늬의 필름을 보여줍니다. 두께는 5µm 와 7μm 이고 온도는 25ºC, 저항은 10Ω, 들이는 2ℓ 라고 적혀 있습니다.'],
    ['첫 어절이 같은 문장 셋', '주전자는 파란색입니다. 주전자는 탁자 위에 있습니다. 주전자는 크고 둥급니다. 옆에는 흰 컵 두 개가 있습니다.'],
  ])('%s 은 지나간다', async (_label, detail) => {
    expect(await describeWith(fields(detail))).toMatchObject({ code: 0, stdout: `${detail}\n` });
  });

  it('끊긴 마지막 문장은 버리고 온전한 문장까지만 쓴다', async () => {
    expect(await describeWith(fields(`${GOOD} 상자에는 큰 글씨로`))).toMatchObject({ code: 0, stdout: `${GOOD}\n` });
  });

  it('네 칸 JSON 이 아니면 글 전체를 설명으로 보고, 풀어 쓴 한글은 모아 쓴다', async () => {
    expect(await describeWith(GOOD.normalize('NFD'))).toMatchObject({ code: 0, stdout: `${GOOD}\n` });
  });
});

describe('describe-image-client 깨끗함(en)', () => {
  it('한국어 규칙은 쓰지 않고, 샌 생각 과정과 지시문은 버린다', async () => {
    expect((await describeWith('Une bouilloire bleue sur la table.', ['--lang', 'en'])).code).toBe(0);
    expectQuiet(await describeWith('<think>plan</think> A blue kettle.', ['--lang', 'en']), 65);
    expectQuiet(await describeWith('What is in this photo? A blue kettle.', ['--lang', 'en']), 65);
  });

  const SENTENCE = 'A blue kettle sits on a wooden table next to two white cups.';
  const describeEn = (detail: string): Promise<Run> =>
    describeWith(JSON.stringify({ main_subject: 'kettle', place_or_background: 'kitchen', color_and_light: 'blue', detailed_description: detail }), ['--lang', 'en']);

  it('칸의 상한 500자에서 끊긴 글은 마지막 온전한 문장에서 맺는다', async () => {
    const whole = Array(8).fill(SENTENCE).join(' ');
    const cut = `${whole} The window behind the table`.slice(0, 500);
    expect(whole.length).toBeLessThan(cut.length);
    expect(await describeEn(cut)).toMatchObject({ code: 0, stdout: `${whole}\n` });
  });

  it.each([
    ['온전한 문장이 없음', '끊김', 'A blue kettle on a wooden table with two white cups next to it and a window behind'],
    ['마침표 없이 끝난 짧은 글', '끊김', 'a blue kettle on a wooden table'],
    ['맺고 남은 글이 40자 미만', '끊김', 'A blue kettle. The table is made of wood and next to it there are two white'],
    ['한자', '다른 글자', `${SENTENCE} The wall is 靑色 and white.`],
    ['가나', '다른 글자', `${SENTENCE} The やかん is new.`],
    ['한글', '다른 글자', `${SENTENCE} The 주전자 is new.`],
    ['키릴', '다른 글자', `${SENTENCE} The чайник is new.`],
    ['아포스트로피 사이의 한자', '다른 글자', `${SENTENCE} The cat's bed is 靑色 and the dog's bowl is red.`],
  ])('%s 은 65(%s) 이고 버린 글을 쓰지 않는다', async (_label, rule, detail) => {
    const run = await describeEn(detail);
    expectQuiet(run, 65, detail.slice(0, 8));
    expect(run.stderr).toContain(rule);
  });

  it.each([
    ['작은따옴표로 옮긴 한글 간판', `${SENTENCE} A sign reads '문 여는 시간' in red.`],
    ['큰따옴표로 옮긴 한글 간판', `${SENTENCE} A sign reads "문 여는 시간" in red.`],
    ['부호 붙은 라틴 글자', `${SENTENCE} The café menu lists a crème brûlée.`],
    ['글자로 치는 단위', `${SENTENCE} The label says 2ℓ, 25ºC, 5µm and 10Ω.`],
    ['소수점', `${SENTENCE} The label says 2.5 kg.`],
    ['첫 어절이 같은 문장 넷', 'The kettle is blue. The table is made of wood. The cups are white. The window is open.'],
  ])('%s 은 지나간다', async (_label, detail) => {
    expect(await describeEn(detail)).toMatchObject({ code: 0, stdout: `${detail}\n` });
  });

  it('끊긴 꼬리에만 있는 한자는 꼬리와 함께 버린다', async () => {
    expect(await describeEn(`${SENTENCE} The wall is 靑色`)).toMatchObject({ code: 0, stdout: `${SENTENCE}\n` });
  });
});
