#!/usr/bin/env node
/**
 * 받아쓰기 사이드카 클라이언트(#1937 단계 4, spec 19.6). MEMENTO_STT_COMMAND 의 한 예다.
 *
 *   MEMENTO_STT_COMMAND=["/usr/local/bin/node", "/app/scripts/stt-http-client.mjs", "http://stt.:8000/transcribe"]
 *
 * 서버가 맨 끝 인자로 붙인 소리 사본을 사이드카에 POST 로 흘려 보내고, 받은 글을 표준 출력에 쓴다.
 * 실패하면 0 아닌 코드로 끝나고 표준 오류에는 고정 문구만 쓴다(녹음 글, 경로, 응답 본문은 쓰지 않는다).
 * 내장 fetch 대신 node:http 를 쓴다: fetch(undici)는 응답 머리를 기본 300초까지만 기다려 긴 녹음이 서버 상한보다 먼저 끊긴다.
 */
import { open } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';

const MAX_RESPONSE_BYTES = 1024 * 1024;
const CONNECT_TIMEOUT_MS = 10_000;
// 응답을 받기 전의 실패가 이만큼 이어지면 그만둔다. 시험용 env 는 서버 runner 가 자식 env 를 비워 운영에서는 닿지 않는다
const RETRY_WINDOW_MS = Number(process.env.STT_HTTP_CLIENT_TEST_RETRY_MS) || 120_000;
const RETRY_DELAY_MS = 2_000;
// 서버 시간 상한의 최댓값(MEMENTO_STT_MAX_SECONDS 14,400 × MEMENTO_STT_TIME_FACTOR 20 + 120초). 서버가 먼저 끊는다
const BACKSTOP_MS = (14_400 * 20 + 120) * 1000;

function fail(reason, code = 1) {
  process.stderr.write(`stt-http-client: ${reason}\n`);
  process.exit(code);
}

const [url, audioPath, ...rest] = process.argv.slice(2);
if (!url || !audioPath || rest.length > 0) fail('사용법: stt-http-client.mjs <사이드카 주소> <소리 파일>', 64);
let target;
try {
  target = new URL(url);
} catch {
  fail('사이드카 주소를 읽지 못했습니다', 64);
}
if (target.protocol !== 'http:' && target.protocol !== 'https:') fail('사이드카 주소는 http 나 https 여야 합니다', 64);

let file;
let size;
try {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- 서버가 만든 사본 경로(명령 계약, spec 19.5)
  file = await open(audioPath, 'r');
  size = (await file.stat()).size;
} catch {
  fail('소리 파일을 열지 못했습니다');
}

setTimeout(() => fail('시간 상한을 넘었습니다'), BACKSTOP_MS).unref();
let failingSince = null;

function attempt() {
  let responded = false;
  const request = (target.protocol === 'https:' ? https : http).request(target, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream', 'content-length': size },
  });
  const connectTimer = setTimeout(() => request.destroy(Object.assign(new Error('connect timeout'), { code: 'ETIMEDOUT' })), CONNECT_TIMEOUT_MS);
  request.on('socket', (socket) =>
    socket.once(target.protocol === 'https:' ? 'secureConnect' : 'connect', () => {
      clearTimeout(connectTimer);
      failingSince = null;
    }),
  );
  request.on('error', (error) => {
    clearTimeout(connectTimer);
    if (responded) return;
    // 사이드카가 아직 뜨지 않았거나 다시 만들어지는 중이면 잠시 뒤 처음부터 다시 보낸다. 실패로 굳으면 다시 받아쓰지 않는다
    failingSince ??= Date.now();
    if (Date.now() - failingSince < RETRY_WINDOW_MS) setTimeout(attempt, RETRY_DELAY_MS);
    else fail(`사이드카 요청 실패(${error.code ?? 'unknown'})`);
  });
  request.on('response', (response) => {
    responded = true;
    if (response.statusCode !== 200) fail(`사이드카 응답 실패(HTTP ${response.statusCode})`);
    const chunks = [];
    let total = 0;
    response.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_RESPONSE_BYTES) fail('사이드카 응답이 1MB 를 넘었습니다');
      chunks.push(chunk);
    });
    response.on('aborted', () => fail('사이드카 응답이 도중에 끊겼습니다'));
    response.on('error', () => fail('사이드카 응답이 도중에 끊겼습니다'));
    response.on('end', () => {
      if (!response.complete) fail('사이드카 응답이 도중에 끊겼습니다');
      process.stdout.write(Buffer.concat(chunks), () => process.exit(0));
    });
  });
  const body = file.createReadStream({ start: 0, autoClose: false });
  body.on('error', () => fail('소리 파일을 읽지 못했습니다'));
  body.pipe(request);
}

attempt();
