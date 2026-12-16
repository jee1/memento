/**
 * 형식이 어긋난 요청(깨진 percent 인코딩, Content-Type 없는 본문, 깊게 중첩된 JSON-RPC 값)을 받아도
 * 서버는 응답을 이어 간다. 운영 기동과 같은 프로세스 처리기가 붙도록 실제 프로세스로 띄운다.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import WebSocket from 'ws';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const HTTP_SERVER = resolve(import.meta.dirname, 'http-server.ts');
const TSX = import.meta.resolve('tsx');
const TOKEN = 'secret-r-0123456789012345678901234';
const DEEP = `${'['.repeat(100_000)}${']'.repeat(100_000)}`;

/** 빈 포트 하나. 서버 설정은 0 을 받지 않는다. */
function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const probe = net.createServer();
    probe.once('error', fail);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => done(port));
    });
  });
}

function send(port: number, method: string, path: string, headers: Record<string, string> = {}, body?: string): Promise<number> {
  return new Promise((done) => {
    const req = http.request({ hostname: '127.0.0.1', port, path, method, headers: { Connection: 'close', ...headers } }, (res) => {
      res.resume();
      res.on('end', () => done(res.statusCode ?? 0));
    });
    // 연결이 끊겨도 시험은 뒤의 생존 확인으로 판정한다
    req.on('error', () => done(0));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function postForReply(port: number, path: string, headers: Record<string, string>, body: string): Promise<{ status: number; body: unknown }> {
  return fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers, body })
    .then(async (res) => ({ status: res.status, body: await res.json() }));
}

function sendWebSocket(port: number, payload: string): Promise<void> {
  return new Promise((done) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    const finish = () => { ws.terminate(); done(); };
    ws.on('open', () => { ws.send(payload); setTimeout(finish, 1_000); });
    ws.on('error', finish);
  });
}

function replyOverWebSocket(port: number, payload: string): Promise<unknown> {
  return new Promise((done, fail) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    ws.on('open', () => ws.send(payload));
    ws.on('message', (data) => { ws.terminate(); done(JSON.parse(data.toString())); });
    ws.on('error', fail);
  });
}

describe('http server with malformed requests', () => {
  let server: ChildProcessWithoutNullStreams;
  let dir = '';
  let port = 0;
  let output = '';

  // 사례마다 새 프로세스를 띄워 한 사례의 결과가 다음 사례에 번지지 않게 한다
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'memento-malformed-'));
    port = await freePort();
    server = spawn(process.execPath, ['--import', TSX, HTTP_SERVER], {
      cwd: dir,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: join(dir, 'home'),
        DB_PATH: join(dir, 'memento.db'),
        PORT: String(port),
        NODE_ENV: 'production',
        EMBEDDING_PROVIDER: 'tfidf',
        MEMENTO_HTTP_AUDIT_LOG_PATH: join(dir, 'audit.log'),
        MEMENTO_API_TOKENS: JSON.stringify([{ id: 'r', secret: TOKEN, scopes: ['tools:read'], agent_id: 'agent-r' }]),
      },
    });
    server.stdout.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
    server.stderr.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
    for (let waited = 0; !output.includes('서버 바인딩 완료'); waited += 100) {
      if (waited > 90_000 || server.exitCode !== null) throw new Error(`server did not start:\n${output.slice(-2000)}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }, 120_000);

  afterEach(() => {
    server?.kill('SIGKILL');
    output = '';
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const auth = { Authorization: `Bearer ${TOKEN}` };
  const json = { ...auth, 'Content-Type': 'application/json' };
  const modernMeta = { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } };
  const cases: Array<[string, () => Promise<unknown>]> = [
    ['tool path with a malformed percent escape', () => send(port, 'GET', '/tools/%E0%A4%A')],
    ['/messages without a Content-Type', () => send(port, 'POST', '/messages?sessionId=none', auth, 'x')],
    ['/mcp with a deeply nested id', () => send(port, 'POST', '/mcp', json, `{"jsonrpc":"2.0","id":${DEEP},"method":"tools/list"}`)],
    ['/mcp modern with a deeply nested id', () =>
      send(port, 'POST', '/mcp', json, `{"jsonrpc":"2.0","id":${DEEP},"method":"tools/list","params":${JSON.stringify(modernMeta)}}`)],
    ['/mcp with a deeply nested method', () => send(port, 'POST', '/mcp', json, `{"jsonrpc":"2.0","id":1,"method":${DEEP}}`)],
    ['WebSocket message with a deeply nested id', () => sendWebSocket(port, `{"jsonrpc":"2.0","id":${DEEP},"method":"tools/list"}`)],
  ];

  for (const [name, request] of cases) {
    it(`keeps answering after ${name}`, async () => {
      await request();
      await new Promise((r) => setTimeout(r, 500));
      expect(server.exitCode, output.slice(-2000)).toBeNull();
      expect(await send(port, 'GET', '/health')).toBe(200);
    }, 60_000);
  }

  it('answers a broken WebSocket message with a parse error and no parser text', async () => {
    const reply = await replyOverWebSocket(port, '{"jsonrpc":"2.0","id":1,');

    expect(reply).toEqual({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  }, 60_000);

  const BROKEN = '{"a": SENTMARK';

  it.each(['/mcp', '/MCP/', '/messages?sessionId=none'])('answers a broken JSON body on %s with a JSON-RPC parse error', async (path) => {
    const reply = await postForReply(port, path, json, BROKEN);

    expect(reply).toEqual({ status: 400, body: { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } } });
  }, 60_000);

  it('answers a broken JSON body on a REST path with fixed text and keeps the body out of the log', async () => {
    const reply = await postForReply(port, '/tools/recall', json, BROKEN);
    await new Promise((r) => setTimeout(r, 500));

    expect(reply).toMatchObject({ status: 400, body: { message: 'Invalid JSON in request body' } });
    expect(JSON.stringify(reply.body)).not.toContain('SENTMARK');
    expect(output).toContain('요청 본문 JSON 파싱 실패');
    expect(output).not.toContain('SENTMARK');
  }, 60_000);

  it.each(['{"a":1}', '[1]', 'false'])('answers a WebSocket request whose id is %s with a null id', async (id) => {
    const reply = await replyOverWebSocket(port, `{"jsonrpc":"2.0","id":${id},"method":"tools/list"}`);

    expect(reply).toMatchObject({ id: null, result: { tools: expect.any(Array) } });
  }, 60_000);

  it('keeps id 0 on a failed WebSocket tool call', async () => {
    const reply = await replyOverWebSocket(port, '{"jsonrpc":"2.0","id":0,"method":"tools/call","params":{"name":"no_such_tool"}}');

    expect(reply).toMatchObject({ id: 0, error: { code: expect.any(Number) } });
  }, 60_000);
});
