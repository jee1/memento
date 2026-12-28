// 컨테이너 안에서 표준 입력으로 받아 도는 첨부 확인 도우미 (#2109). docker-attachment-restart-smoke.sh 가 부른다.
/* eslint-disable security/detect-non-literal-fs-filename -- 컨테이너 안 /app/data 아래 고정 경로와 검증한 회차 이름만 쓴다. */
// node --input-type=module - <단계> 로 돌아 이미지 안 경로와 상관없이 쓸 수 있다. 서버 모듈은 /app 기준으로 불러온다.
//   setup        받는 폴더와 가짜 받아쓰기 명령을 만든다(서버 사용자로).
//   round <이름>  이름마다 다른 그림(PNG), PDF, 소리(WAV)를 만들어 remember 로 넣고(같은 바이트면 중복으로 합쳐져 변환을 건너뛴다),
//                소리는 받아쓰기가 끝날 때까지 기다린다. 임시 폴더가 0700 인지도 본다.
import { chmodSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const appRequire = createRequire('/app/package.json');
const dataDir = '/app/data';
const inbox = join(dataDir, 'inbox');
const sttCommand = join(dataDir, 'stt-bin', 'fake-stt.sh');
const [step, label = ''] = process.argv.slice(2);

function fail(message) {
  process.stderr.write(`FAIL ${label} ${message}\n`);
  process.exit(1);
}

function minimalPdf(text, { width = 300, fontSize = 18 } = {}) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} 100] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>`,
    null,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  const stream = `BT /F1 ${fontSize} Tf 20 50 Td (${text}) Tj ET`;
  objects[3] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  let body = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((obj, i) => {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, '0')} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

async function drawPng(text) {
  const { PDFiumLibrary } = createRequire('/app/attachment-modules/package.json')('@hyzyla/pdfium');
  const library = await PDFiumLibrary.init();
  const document = await library.loadDocument(minimalPdf(text, { width: Math.max(720, text.length * 30), fontSize: 36 }));
  const bitmap = await document.getPage(0).render({ scale: 2, colorSpace: 'Gray' });
  await document.destroy();
  await library.destroy();
  return appRequire('sharp')(Buffer.from(bitmap.data), { raw: { width: bitmap.width, height: bitmap.height, channels: 1 } })
    .png()
    .toBuffer();
}

function quietWav(seconds, seed) {
  const rate = 8000;
  const data = Buffer.alloc(rate * 2 * seconds);
  for (let i = 0; i < seed.length; i += 1) data.writeInt16LE(seed.charCodeAt(i), i * 2);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36);
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

async function setup() {
  mkdirSync(inbox, { recursive: true, mode: 0o700 });
  mkdirSync(join(dataDir, 'stt-bin'), { recursive: true, mode: 0o700 });
  writeFileSync(sttCommand, '#!/bin/sh\necho "restart smoke transcript"\n', { mode: 0o700 });
  chmodSync(sttCommand, 0o700);
}

async function remember(path) {
  const res = await fetch('http://127.0.0.1:9001/tools/remember', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.SMOKE_TOKEN}` },
    body: JSON.stringify({ type: 'episodic', content: `restart smoke ${label} ${path}`, attachments: [{ path }] }),
  });
  const text = await res.text();
  const code = text.match(/"(attachments?_[a-z_]+)"/)?.[1];
  if (!res.ok || code) fail(`${path}: HTTP ${res.status} ${code ?? text.slice(0, 300)}`);
  const id = text.match(/"(mem_[A-Za-z0-9_]+)"/)?.[1];
  if (!id) fail(`${path}: 응답에 기억 id 가 없음 ${text.slice(0, 300)}`);
  process.stdout.write(`ok ${label} ${path}\n`);
  return id;
}

function readDb(fn) {
  const Database = appRequire('better-sqlite3');
  const db = new Database(process.env.DB_PATH, { readonly: true, fileMustExist: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

async function round() {
  if (!/^[a-z0-9-]{1,32}$/.test(label)) fail('이름은 영소문자, 숫자, - 로');
  // 글자가 없는 그림은 attachment_conversion_empty 라 이름을 그려 넣는다(이름마다 바이트도 달라진다).
  // 운영 이미지에는 글꼴이 없어 SVG 글자는 빈 네모가 된다. PDFium 은 Helvetica 를 내장해 글꼴 없이 그린다.
  const drawn = `SMOKE ${label.toUpperCase()}`;
  const png = await drawPng(drawn);
  writeFileSync(join(inbox, `${label}.png`), png, { mode: 0o600 });
  writeFileSync(join(inbox, `${label}.pdf`), minimalPdf(`restart smoke ${label}`), { mode: 0o600 });
  writeFileSync(join(inbox, `${label}.wav`), quietWav(1, label), { mode: 0o600 });
  const imageId = await remember(`${label}.png`);
  // 본문에는 호출자 문장에도 이름이 있어 includes 로는 확인이 안 된다. 그린 글자만 있는 줄을 찾는다.
  const imageContent = readDb((db) => db.prepare('SELECT content FROM memory_item WHERE id = ?').get(imageId)?.content ?? '');
  const letters = (s) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!imageContent.split('\n').some((line) => letters(line) === letters(drawn))) {
    fail(`${label}.png: 읽은 글에 「${drawn}」 줄이 없음 ${JSON.stringify(imageContent.slice(0, 300))}`);
  }
  process.stdout.write(`ok ${label} 그림 글자 「${drawn}」 읽음\n`);
  await remember(`${label}.pdf`);
  const soundId = await remember(`${label}.wav`);
  // 일꾼이 실패하면 작업 행을 지우므로 행 상태만으로는 성공을 모른다. 가짜 명령의 문장이 그 기억 본문에 들어갔는지 본다.
  const deadline = Date.now() + 120_000;
  for (;;) {
    // 작업 수를 본문보다 먼저 읽는다. 반대 순서면 두 읽기 사이에 끝난 작업을 「작업 없음」으로 잘못 본다.
    const pending = readDb((db) =>
      db.prepare(`SELECT count(*) AS n FROM attachment_transcription_job WHERE memory_id = ? AND state IN ('queued', 'running')`).get(soundId).n,
    );
    const content = readDb((db) => db.prepare('SELECT content FROM memory_item WHERE id = ?').get(soundId)?.content ?? '');
    if (content.includes('restart smoke transcript')) break;
    if (pending === 0 && Date.now() > deadline - 110_000) fail(`받아쓴 글이 기억에 들어가지 않음(작업 없음)`);
    if (Date.now() > deadline) fail('받아쓰기가 끝나지 않음');
    await new Promise((r) => setTimeout(r, 1000));
  }
  for (const dir of ['tmp/attachments', 'tmp/stt-spool']) {
    const mode = statSync(join(dataDir, dir)).mode & 0o777;
    if (mode !== 0o700) fail(`${dir} 권한 ${mode.toString(8)}`);
  }
  process.stdout.write(`ok ${label} 받아쓰기 끝, 임시 폴더 0700\n`);
}

if (step === 'setup') await setup();
else if (step === 'round') await round();
else fail(`모르는 단계 ${step}`);
