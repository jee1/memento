#!/usr/bin/env node
/**
 * 그림 설명 클라이언트(#1937 단계 9, spec 21.4). MEMENTO_IMAGE_DESCRIBE_COMMAND 의 한 예다.
 *
 *   MEMENTO_IMAGE_DESCRIBE_COMMAND=["/usr/local/bin/node", "/app/scripts/describe-image-client.mjs", "http://10.0.0.5:8000/v1/chat/completions", "my-vision-model"]
 *
 * 인자: <chat/completions 주소> <모델 이름> [--lang ko|en] [--key-file <절대 경로>] [--extra-body '<JSON 객체>'] <그림 사본>
 * 서버가 맨 끝 인자로 붙인 그림 사본(JPEG)을 OpenAI 호환 주소 하나에 보내고, 받은 설명을 표준 출력에 쓴다.
 * 끝 코드: 0 설명, 65 글이 깨끗하지 않음, 75 잠시 안 됨이나 설정 문제, 1 이 그림을 설명하지 못함.
 * 표준 오류에는 고정 문구만 쓴다(키, 주소, 경로, 받은 글은 쓰지 않는다).
 */
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';

const CANNOT_DESCRIBE = 1;
const UNCLEAN = 65;
const TRY_LATER = 75;
const MAX_RESPONSE_BYTES = 1024 * 1024;
// 서버의 명령 상한(600초)보다 짧다: 바쁜 모델 서버가 「시간 상한 초과」 가 아니라 75 로 끝난다.
// 시험용 env 는 서버 runner 가 자식 env 를 비워 운영에서는 닿지 않는다
const DEADLINE_MS = Number(process.env.DESCRIBE_CLIENT_TEST_DEADLINE_MS) || 540_000;
/** 이 상태만 그 그림의 문제로 본다. 나머지(인증, 없는 주소, 리다이렉트, 바쁨, 5xx)는 기다리거나 설정을 고치면 풀린다 */
const PHOTO_REJECTED = new Set([400, 413, 415, 422]);
const SCHEMA_REJECTED = new Set([400, 422]);
const MIN_DETAIL = 40;
/** 묘사 칸의 상한(500자)과 모양 제한 없는 답(max_tokens 700)보다 넉넉하다. 더 긴 글은 검사 정규식이 오래 걸리기도 해 먼저 버린다 */
const MAX_DETAIL = 4000;

const koreanField = (min, max) => ({ type: 'string', pattern: `^[가-힣0-9 ,.]{${min},${max}}$` });
const field = (min, max) => ({ type: 'string', minLength: min, maxLength: max });

/** 앞의 세 칸은 짧은 답을 먼저 쓰게 해 묘사가 지시문 되풀이로 흐르지 않게 한다. 출력에는 마지막 칸만 쓴다 */
const PROMPTS = {
  ko: {
    question: '이 사진에 무엇이 찍혀 있나요?',
    face: '사진에 사람이 있어도 얼굴을 보고 누구인지 알아내지 않고 이름을 쓰지 않습니다.',
    fields: { 주요_대상: koreanField(2, 80), 장소나_배경: koreanField(2, 80), 색과_빛: koreanField(2, 80), 자세한_묘사: koreanField(MIN_DETAIL, 500) },
    rule: koreanRule,
  },
  en: {
    question: 'What is in this photo?',
    face: 'Even if people appear in the photo, do not work out who they are from their faces and do not write names.',
    fields: { main_subject: field(2, 80), place_or_background: field(2, 80), color_and_light: field(2, 80), detailed_description: field(MIN_DETAIL, 500) },
    rule: englishRule,
  },
};

function fail(reason, code) {
  process.stderr.write(`describe-image-client: ${reason}\n`);
  process.exit(code);
}

/** 인자가 틀린 것은 그림이 아니라 설정의 문제라 75 다. 고치면 기다리던 작업이 이어서 돈다 */
const badConfig = (reason) => fail(reason, TRY_LATER);

function parseArgs(argv) {
  const usage = "사용법: describe-image-client.mjs <주소> <모델> [--lang ko|en] [--key-file <절대 경로>] [--extra-body '<JSON 객체>'] <그림>";
  const image = argv.at(-1);
  const [url, model, ...options] = argv.slice(0, -1);
  if (!url || !model || !image || options.length % 2 !== 0) badConfig(usage);
  const parsed = { url, model, image, lang: 'ko', keyFile: null, extraBody: {} };
  for (let i = 0; i < options.length; i += 2) {
    const value = options[i + 1];
    if (options[i] === '--lang' && Object.hasOwn(PROMPTS, value)) parsed.lang = value;
    else if (options[i] === '--key-file' && path.isAbsolute(value)) parsed.keyFile = value;
    else if (options[i] === '--extra-body') parsed.extraBody = parseExtraBody(value);
    else badConfig(usage);
  }
  return parsed;
}

function parseExtraBody(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    badConfig('--extra-body 가 JSON 이 아닙니다');
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) badConfig('--extra-body 는 JSON 객체여야 합니다');
  return value;
}

function parseTarget(url) {
  let target;
  try {
    target = new URL(url);
  } catch {
    badConfig('주소를 읽지 못했습니다');
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') badConfig('주소는 http 나 https 여야 합니다');
  if (target.username || target.password) badConfig('주소에 사용자 정보를 넣지 않습니다. 키는 --key-file 로 줍니다');
  return target;
}

async function readKey(file) {
  let key;
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- 운영자가 명령에 적은 키 파일
    key = (await readFile(file, 'utf8')).trim();
  } catch {
    badConfig('키 파일을 읽지 못했습니다');
  }
  if (!/^[\x21-\x7e]+$/.test(key)) badConfig('키 파일의 내용이 한 줄짜리 키가 아닙니다');
  return key;
}

async function readImage(file) {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- 서버가 만든 사본 경로(명령 계약, spec 21.4)
    return await readFile(file);
  } catch {
    return fail('그림 파일을 읽지 못했습니다', CANNOT_DESCRIBE);
  }
}

function photoContent(prompt, image) {
  return [
    { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${image.toString('base64')}` } },
    { type: 'text', text: `${prompt.question} ${prompt.face}` },
  ];
}

function requestBody({ model, extraBody }, prompt, content, withSchema) {
  const { response_format: _dropped, ...extra } = extraBody;
  const body = {
    temperature: 0.2,
    max_tokens: 700,
    ...extra,
    model,
    messages: [{ role: 'user', content }],
  };
  if (!withSchema) return body;
  const schema = { type: 'object', properties: prompt.fields, required: Object.keys(prompt.fields), additionalProperties: false };
  return { ...body, response_format: { type: 'json_schema', json_schema: { name: 'photo_description', strict: true, schema } } };
}

/** 주소 하나에 한 번 보낸다. 리다이렉트를 따라가지 않고, 자기 agent 를 써서 프록시 환경 변수(NODE_USE_ENV_PROXY)도 읽지 않는다 */
function post(target, key, body) {
  const transport = target.protocol === 'https:' ? https : http;
  const data = Buffer.from(JSON.stringify(body));
  const headers = { 'content-type': 'application/json', 'content-length': data.length };
  if (key) headers.authorization = `Bearer ${key}`;
  return new Promise((resolve) => {
    const request = transport.request(target, { method: 'POST', headers, agent: new transport.Agent() });
    request.on('error', (error) => fail(`모델 서버 요청 실패(${error.code ?? 'unknown'})`, TRY_LATER));
    request.on('response', (response) => {
      const broken = () => fail('모델 서버 응답이 도중에 끊겼습니다', TRY_LATER);
      const chunks = [];
      let total = 0;
      response.on('data', (chunk) => {
        total += chunk.length;
        if (total > MAX_RESPONSE_BYTES) fail('모델 서버 응답이 1MB 를 넘었습니다', TRY_LATER);
        chunks.push(chunk);
      });
      response.on('aborted', broken);
      response.on('error', broken);
      response.on('end', () => (response.complete ? resolve({ status: response.statusCode, text: Buffer.concat(chunks).toString('utf8') }) : broken()));
    });
    request.end(data);
  });
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** 네 칸 JSON 이면 묘사 칸, 아니면(모양 제한을 모르는 서버) 글 전체 */
function detailOf(answer, prompt) {
  const names = Object.keys(prompt.fields);
  const detail = parseJson(answer)?.[names.at(-1)];
  return (typeof detail === 'string' ? detail : answer).trim();
}

const SENTENCE_END = /[.!?]['’”")]?(?=\s|$)/g;
/** 간판이나 상표를 따옴표로 옮긴 부분. 영어 줄, 한글 비율, 라틴 밖 글자를 볼 때 뺀다 */
const QUOTED = /(?<![A-Za-z0-9])['‘“](?:[^'‘’“”\n]|(?<=[A-Za-z])['’](?=[A-Za-z])){1,160}['’”](?![A-Za-z])|"[^"\n]{1,160}"/g;
const HANGUL = /[가-힣ㄱ-ㅣ]/;
/** 유니코드가 글자로 치지만 단위와 구분점으로 쓰는 것(마이크로, 옴, 도, 리터, 아래아 점). NFC 를 지난 모양이다 */
const UNIT_LETTERS = /[µμΩºªℓㆍ]/g;

/** 마지막 온전한 문장까지. 끝이 온전하면 그대로, 온전한 문장이 없으면 빈 글 */
function wholeSentences(text) {
  const last = [...text.matchAll(SENTENCE_END)].at(-1);
  return last ? text.slice(0, last.index + last[0].length) : '';
}

/** 첫 words 어절이 같은 문장이 이어진 가장 긴 수 */
function longestSameStart(text, words) {
  let best = 0;
  let run = 0;
  let previous = null;
  for (const sentence of text.split(/(?<=[.!?])\s+/)) {
    const head = sentence.split(/\s+/).slice(0, words).join(' ');
    run = head === previous ? run + 1 : 1;
    previous = head;
    best = Math.max(best, run);
  }
  return best;
}

/** 지시문이 샌 글. 언어와 상관없이 본다. 앞 세 칸에 샌 것도 잡으려고 답 전체에서 질문과 문구를 찾는다 */
function leakRule(answer, detail, prompt) {
  if (/<\/?\w+>/.test(detail)) return '꼬리표';
  if ([prompt.question, prompt.face].some((s) => answer.includes(s.replace(/[.?]$/, '')))) return '지시문 되풀이';
  if (Object.keys(prompt.fields).some((name) => detail.includes(name))) return '칸 이름';
  return null;
}

/** 한국어 설명의 깨끗함(spec 21.4 의 표). 걸린 규칙 이름, 깨끗하면 null */
function koreanRule(detail) {
  const letters = detail.replace(UNIT_LETTERS, '').match(/\p{L}/gu) ?? [];
  if (letters.some((c) => !HANGUL.test(c) && c > '\x7f')) return '다른 글자';
  const bare = detail.replace(QUOTED, ' ').replace(UNIT_LETTERS, '');
  if (/[A-Za-z]+(?:[ ,.]+[A-Za-z]+){3,}/.test(bare)) return '영어 줄';
  const bareLetters = bare.match(/\p{L}/gu) ?? [];
  if (bareLetters.length === 0 || bareLetters.filter((c) => HANGUL.test(c)).length / bareLetters.length < 0.6) return '한글 60% 미만';
  if (longestSameStart(detail, 1) >= 4 || longestSameStart(detail, 2) >= 3) return '같은 시작';
  return null;
}

/** 영어 설명의 깨끗함. 따옴표로 옮긴 간판 글자 밖에 라틴 문자가 아닌 글자가 있으면 다른 언어가 섞인 글이다 */
function englishRule(detail) {
  const bare = detail.replace(QUOTED, ' ').replace(UNIT_LETTERS, '');
  return /(?!\p{Script=Latin})\p{L}/u.test(bare) ? '다른 글자' : null;
}

function cleanDescription(choice, prompt) {
  const unclean = (rule) => fail(`글이 깨끗하지 않습니다(${rule})`, UNCLEAN);
  if (choice.finish_reason !== 'stop') unclean('길이 제한');
  const answer = typeof choice.message?.content === 'string' ? choice.message.content.normalize('NFC') : '';
  const full = detailOf(answer, prompt);
  if (full === '') unclean('빈 글');
  if (full.length > MAX_DETAIL) unclean('너무 긴 글');
  const leaked = leakRule(answer, full, prompt);
  if (leaked) unclean(leaked);
  const detail = wholeSentences(full);
  if (detail !== full && detail.length < MIN_DETAIL) unclean('끊김');
  const rule = prompt.rule(detail);
  if (rule) unclean(rule);
  return detail;
}

const args = parseArgs(process.argv.slice(2));
const prompt = PROMPTS[args.lang];
const target = parseTarget(args.url);
const key = args.keyFile ? await readKey(args.keyFile) : null;
const image = await readImage(args.image);
setTimeout(() => fail('모델 서버의 응답을 기다리다 시간이 지났습니다', TRY_LATER), DEADLINE_MS);

const content = photoContent(prompt, image);
let response = await post(target, key, requestBody(args, prompt, content, true));
// 모양 제한을 모르는 서버에는 같은 주소에 그것만 빼고 한 번 더 보낸다
if (SCHEMA_REJECTED.has(response.status)) response = await post(target, key, requestBody(args, prompt, content, false));
if (SCHEMA_REJECTED.has(response.status)) {
  // 400, 422 는 그림 거절이기도 하고 틀린 모델 이름이나 --extra-body 이기도 하다. 그림을 뺀 같은 요청도 거절되면 설정의 문제다
  const probe = await post(target, key, requestBody(args, prompt, [{ type: 'text', text: '1' }], false));
  if (probe.status !== 200) fail(`그림이 없는 요청도 거절됐습니다(HTTP ${probe.status}). 모델 이름과 --extra-body 를 확인하십시오`, TRY_LATER);
}
if (response.status !== 200) {
  fail(`모델 서버 응답 실패(HTTP ${response.status})`, PHOTO_REJECTED.has(response.status) ? CANNOT_DESCRIBE : TRY_LATER);
}
const choice = parseJson(response.text)?.choices?.[0];
if (!choice) fail('모델 서버의 응답 모양이 다릅니다', TRY_LATER);
process.stdout.write(`${cleanDescription(choice, prompt)}\n`, () => process.exit(0));
