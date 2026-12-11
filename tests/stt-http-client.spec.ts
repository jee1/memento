import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * #1937 단계 4 PR 4: 받아쓰기 사이드카 클라이언트(spec 19.6). 명령 계약(19.5)대로 맨 끝 인자의 소리 사본을
 * 사이드카에 보내고 받은 글을 표준 출력에 쓴다. 실패는 0 아닌 끝 코드와 녹음 글, 경로가 없는 stderr 다.
 */
const CLIENT = join(process.cwd(), 'scripts/stt-http-client.mjs');
const SECRET_TEXT = '비밀 회의 내용 받아쓴 글';

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

let dir: string;
let audio: string;
const servers: Server[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'stt-client-'));
  audio = join(dir, 'job-1234.wav');
  writeFileSync(audio, Buffer.from('RIFF....WAVEfmt 녹음 바이트'));
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
  rmSync(dir, { recursive: true, force: true });
});

async function serve(handler: Handler): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/transcribe`;
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
  pid: number;
}

function runClient(args: string[], onSpawn?: (pid: number) => void): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLIENT, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, STT_HTTP_CLIENT_TEST_RETRY_MS: '1000' },
    });
    onSpawn?.(child.pid!);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString('utf8')));
    child.stderr.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
    child.on('close', (code) => resolve({ code, stdout, stderr, pid: child.pid! }));
  });
}

function expectQuietFailure(run: Run): void {
  expect(run.code).not.toBe(0);
  expect(run.stdout).toBe('');
  expect(run.stderr).not.toContain(SECRET_TEXT);
  expect(run.stderr).not.toContain(dir);
  expect(run.stderr).not.toContain('job-1234');
}

describe('stt-http-client', () => {
  it('사본 바이트를 Content-Length 와 함께 POST 로 보내고 받은 글을 표준 출력에 쓴다', async () => {
    let received: { method?: string; path?: string; length?: string; type?: string; body?: Buffer } = {};
    const url = await serve(async (req, res) => {
      const body = await readBody(req);
      received = { method: req.method, path: req.url, length: req.headers['content-length'], type: req.headers['content-type'], body };
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end('안녕하세요\n두 번째 줄\n');
    });
    const run = await runClient([`${url}?light=1`, audio]);
    expect(run).toMatchObject({ code: 0, stdout: '안녕하세요\n두 번째 줄\n', stderr: '' });
    expect(received.method).toBe('POST');
    expect(received.path).toBe('/transcribe?light=1');
    expect(received.type).toBe('application/octet-stream');
    expect(received.length).toBe(String(readFileSync(audio).length));
    expect(received.body!.equals(readFileSync(audio))).toBe(true);
  });

  it('200 이 아니면 0 아닌 코드로 끝나고 응답 본문과 경로를 stderr 에 쓰지 않는다', async () => {
    const url = await serve(async (req, res) => {
      await readBody(req);
      res.writeHead(500).end(`${SECRET_TEXT} ${audio}`);
    });
    const run = await runClient([url, audio]);
    expectQuietFailure(run);
    expect(run.stderr).toContain('HTTP 500');
  });

  it('리다이렉트를 따라가지 않는다', async () => {
    let targetHit = false;
    const target = await serve((_req, res) => {
      targetHit = true;
      res.end(SECRET_TEXT);
    });
    const url = await serve(async (req, res) => {
      await readBody(req);
      res.writeHead(302, { location: target }).end();
    });
    const run = await runClient([url, audio]);
    expectQuietFailure(run);
    expect(run.stderr).toContain('HTTP 302');
    expect(targetHit).toBe(false);
  });

  it('응답이 1MB 를 넘으면 표준 출력에 아무것도 쓰지 않고 실패한다', async () => {
    const url = await serve(async (req, res) => {
      await readBody(req);
      res.writeHead(200).end(Buffer.alloc(1024 * 1024 + 1, 0x61));
    });
    expectQuietFailure(await runClient([url, audio]));
  });

  it('응답이 Content-Length 보다 먼저 끊기면 받은 앞부분을 쓰지 않고 실패한다', async () => {
    const url = await serve(async (req, res) => {
      await readBody(req);
      res.writeHead(200, { 'content-length': '100' });
      res.write(SECRET_TEXT);
      setTimeout(() => res.socket?.destroy(), 50);
    });
    expectQuietFailure(await runClient([url, audio]));
  });

  it('사이드카에 연결하지 못하면 실패한다', async () => {
    const url = await serve(() => {});
    await new Promise((r) => servers.pop()!.close(r));
    const run = await runClient([url, audio]);
    expectQuietFailure(run);
  });

  it('연결된 뒤 응답 없이 끊기면 다시 보내지 않고 실패한다', async () => {
    let requests = 0;
    const url = await serve((req) => {
      requests += 1;
      req.socket.destroy();
    });
    expectQuietFailure(await runClient([url, audio]));
    expect(requests).toBe(1);
  });

  it('사이드카가 늦게 뜨면 다시 시도해 받아쓴 글을 받는다', async () => {
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
    const port = (probe.address() as AddressInfo).port;
    await new Promise((r) => probe.close(r));
    const late = createServer(async (req, res) => {
      await readBody(req);
      res.end('늦게 뜬 사이드카');
    });
    servers.push(late);
    const running = runClient([`http://127.0.0.1:${port}/transcribe`, audio]);
    await new Promise((r) => setTimeout(r, 500));
    await new Promise<void>((r) => late.listen(port, '127.0.0.1', r));
    expect(await running).toMatchObject({ code: 0, stdout: '늦게 뜬 사이드카' });
  });

  it('인자가 틀리면(소리 경로 없음, http 가 아닌 주소, 없는 파일) 실패하고 경로를 쓰지 않는다', async () => {
    const url = await serve((_req, res) => res.end('x'));
    expectQuietFailure(await runClient([url]));
    expectQuietFailure(await runClient([`file://${audio}`, audio]));
    expectQuietFailure(await runClient([url, join(dir, 'job-1234-missing.wav')]));
  });

  it('서버가 클라이언트를 끝내면(SIGTERM) 사이드카 쪽 연결이 닫힌다', async () => {
    let pid = 0;
    const closed = new Promise<void>((resolve) => {
      void serve(async (req) => {
        await readBody(req);
        req.socket.on('close', () => resolve());
        process.kill(pid, 'SIGTERM');
      }).then((url) => runClient([url, audio], (p) => (pid = p)));
    });
    await closed;
  });

  it.skipIf(process.platform !== 'linux')('큰 파일을 메모리에 다 올리지 않고 흘려 보낸다', async () => {
    const big = join(dir, 'big.wav');
    writeFileSync(big, '');
    truncateSync(big, 300 * 1024 * 1024);
    let pid = 0;
    let peakKb = 0;
    let receivedBytes = 0;
    const url = await serve((req, res) => {
      req.on('data', (c: Buffer) => (receivedBytes += c.length));
      req.on('end', () => {
        peakKb = Number(/VmHWM:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))![1]);
        res.end('ok');
      });
    });
    const run = await runClient([url, big], (p) => (pid = p));
    expect(run.code).toBe(0);
    expect(receivedBytes).toBe(300 * 1024 * 1024);
    expect(peakKb).toBeLessThan(150 * 1024);
  });
});
