import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  cleanupTestDatabase,
  setupTestDatabase,
  type TestDatabaseContext,
} from './test/helpers/test-database.js';

const SECRET = 'secret-a-0123456789012345678901234';
const SECRET_OPERATOR = 'secret-o-0123456789012345678901234';
const OVER = 65;

/** depth 겹의 배열. 문자열로 만들어 보내는 쪽이 깊이에 걸리지 않게 한다. */
const nested = (depth: number) => `${'['.repeat(depth)}${']'.repeat(depth)}`;

function send(port: number, method: string, path: string, body?: string, token = SECRET): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Connection: 'close' },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({ statusCode: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

async function sendWebSocket(port: number, payload: string): Promise<Record<string, unknown>> {
  const { default: WebSocket } = await import('ws');
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`, { headers: { Authorization: `Bearer ${SECRET}` } });
    const timer = setTimeout(() => { ws.terminate(); reject(new Error('no WebSocket reply')); }, 20_000);
    ws.on('open', () => ws.send(payload));
    ws.on('message', (data) => {
      clearTimeout(timer);
      ws.terminate();
      resolve(JSON.parse(String(data)) as Record<string, unknown>);
    });
    ws.on('error', (error) => { clearTimeout(timer); reject(error); });
  });
}

function sessionStart(session: string, extensions: string): string {
  return `{"contract_version":1,"event_id":"evt-${session}","event_type":"SESSION_START","occurred_at":"${new Date().toISOString()}",`
    + `"adapter_name":"codex","adapter_version":"1.0.0","session_id":"${session}","sequence_no":0,"scope":{},`
    + `"payload":{"client_version":"1.0.0","initial_context":"depth probe","extensions":{"probe":${extensions}}}}`;
}

const toolCall = (args: string) => `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"recall","arguments":${args}}}`;

describe('deeply nested JSON bodies', () => {
  let ctx: TestDatabaseContext | null = null;
  let closeServer: (() => Promise<void>) | null = null;

  async function startRealHttpServer(): Promise<number> {
    const { __test, cleanup } = await import('./http-server.js');
    __test.setTestDependencies({ database: ctx!.db, serverServices: ctx!.services });
    await __test.initializeServer();
    const server = __test.getServer() as http.Server;
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    closeServer = async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await cleanup();
    };
    return (server.address() as AddressInfo).port;
  }

  beforeEach(async () => {
    vi.stubEnv('ADMIN_API_KEY', '');
    vi.stubEnv('MEMENTO_API_TOKENS', JSON.stringify([
      { id: 'a', secret: SECRET, scopes: ['tools:invoke'], agent_id: 'agent-a' },
      { id: 'o', secret: SECRET_OPERATOR, scopes: ['tools:invoke'] },
    ]));
    vi.resetModules();
    ctx = await setupTestDatabase();
    await ctx.services.batchScheduler?.stop();
  });

  afterEach(async () => {
    if (closeServer) {
      await closeServer();
      closeServer = null;
    }
    await cleanupTestDatabase(ctx);
    ctx = null;
    vi.unstubAllEnvs();
  });

  const entries: Array<[string, string, (deep: string) => string]> = [
    ['/mcp tool arguments', '/mcp', (deep) => toolCall(`{"query":"q","type":"semantic","filters":${deep}}`)],
    ['/mcp method', '/mcp', (deep) => `{"jsonrpc":"2.0","id":1,"method":${deep}}`],
    ['/messages method', '/messages?sessionId=none', (deep) => `{"jsonrpc":"2.0","id":1,"method":${deep}}`],
    ['/tools arguments', '/tools/recall', (deep) => `{"query":"q","type":"semantic","filters":${deep}}`],
    ['/api/v1/agent event payload', '/api/v1/agent/sessions', (deep) => sessionStart('ses-deep', deep)],
  ];

  for (const [name, path, body] of entries) {
    it(`answers ${name} nested past the limit with 400`, async () => {
      const port = await startRealHttpServer();
      const response = await send(port, 'POST', path, body(nested(OVER)));
      expect({ status: response.statusCode, nesting: response.body.includes('nesting') }).toEqual({ status: 400, nesting: true });
    }, 60_000);
  }

  it('answers the agent API with a non-retryable agent error', async () => {
    const port = await startRealHttpServer();
    const response = await send(port, 'POST', '/api/v1/agent/sessions', sessionStart('ses-deep-format', nested(OVER)));
    expect({ status: response.statusCode, body: JSON.parse(response.body) as unknown }).toEqual({
      status: 400,
      body: { status: 400, reason_code: 'INVALID_PAYLOAD', message: expect.stringContaining('nesting'), retryable: false },
    });
  }, 60_000);

  it('answers each event of a batch on its own and stores the events within the limit', async () => {
    const port = await startRealHttpServer();
    const { logger } = await import('@memento/core');
    const warn = vi.spyOn(logger, 'warn');
    const batch = `{"events":[${sessionStart('ses-batch-ok', nested(40))},${sessionStart('ses-batch-deep', nested(OVER))}]}`;
    const response = await send(port, 'POST', '/api/v1/agent/observations:ingest', batch);
    expect({ status: response.statusCode, results: (JSON.parse(response.body) as { results: unknown[] }).results }).toEqual({
      status: 200,
      results: [
        expect.objectContaining({ event_id: 'evt-ses-batch-ok', status: expect.not.stringMatching(/INVALID|DEGRADED/) }),
        expect.objectContaining({ event_id: 'evt-ses-batch-deep', status: 'INVALID', reason_code: 'INVALID_PAYLOAD' }),
      ],
    });
    expect(ctx!.db.prepare(`SELECT id FROM agent_session ORDER BY id`).all()).toEqual([{ id: 'ses-batch-ok' }]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('nesting'), expect.objectContaining({ refused: 1, batch: 2 }));
    // 봉투가 깊으면 묶음 전체를 거절한다
    const envelope = await send(port, 'POST', '/api/v1/agent/observations:ingest', `{"events":[${sessionStart('ses-batch-envelope', '1')}],"extra":${nested(OVER)}}`);
    expect({ status: envelope.statusCode, reason: (JSON.parse(envelope.body) as { reason_code?: string }).reason_code }).toEqual({ status: 400, reason: 'INVALID_PAYLOAD' });
    expect(ctx!.db.prepare(`SELECT COUNT(*) AS n FROM agent_session WHERE id = 'ses-batch-envelope'`).get()).toEqual({ n: 0 });
  }, 60_000);

  it('logs one warning line without the body when it refuses an agent request', async () => {
    const port = await startRealHttpServer();
    const { logger } = await import('@memento/core');
    const warn = vi.spyOn(logger, 'warn');
    await send(port, 'POST', '/api/v1/agent/sessions', sessionStart('ses-deep-log', nested(OVER)));
    const calls = warn.mock.calls.filter(([message]) => String(message).includes('nesting'));
    expect(calls).toEqual([[expect.any(String), { method: 'POST', path: '/api/v1/agent/sessions' }]]);
  }, 60_000);

  it('refuses a transcript line nested past the limit and names the line', async () => {
    const port = await startRealHttpServer();
    const jsonl = [sessionStart('ses-transcript-ok', '"plain"'), sessionStart('ses-transcript-deep', nested(OVER))].join('\n');
    const response = await send(port, 'POST', '/api/v1/agent/transcripts/import', JSON.stringify({ jsonl }), SECRET_OPERATOR);
    expect({ status: response.statusCode, body: JSON.parse(response.body) as unknown }).toEqual({
      status: 400,
      body: expect.objectContaining({ reason_code: 'INVALID_PAYLOAD', line: 2, message: expect.stringContaining('nesting') }),
    });
  }, 60_000);

  it('applies the nesting limit to arguments that carry JSON as text', async () => {
    const port = await startRealHttpServer();
    const notes = `{"x":${nested(OVER)}}`;
    const args = JSON.stringify({ content: 'depth probe note', type: 'procedural', reflection_notes: notes });
    const response = await send(port, 'POST', '/mcp', `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"remember","arguments":${args}}}`);
    const reply = JSON.parse(response.body) as { error?: { code: number; data?: unknown; message: string } };
    expect({ code: reply.error?.code, nesting: JSON.stringify(reply.error).includes('nesting') }).toEqual({ code: -32602, nesting: true });
    expect(ctx!.db.prepare(`SELECT COUNT(*) AS n FROM memory_item WHERE content = 'depth probe note'`).get()).toEqual({ n: 0 });
  }, 60_000);

  it('closes a WebSocket whose message is larger than the HTTP body limit', async () => {
    const port = await startRealHttpServer();
    const { default: WebSocket } = await import('ws');
    const code = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/`, { headers: { Authorization: `Bearer ${SECRET}` } });
      ws.on('open', () => ws.send(`{"jsonrpc":"2.0","id":1,"method":"tools/list","pad":"${'x'.repeat(1024 * 1024 + 1)}"}`));
      const timer = setTimeout(() => reject(new Error('WebSocket stayed open')), 20_000);
      ws.on('close', (closeCode) => { clearTimeout(timer); resolve(closeCode); });
      ws.on('error', () => undefined);
    });
    expect(code).toBe(1009);
  }, 60_000);

  it('answers a WebSocket message nested past the limit with an invalid request error', async () => {
    const port = await startRealHttpServer();
    for (const message of [
      `{"jsonrpc":"2.0","id":${nested(OVER)},"method":"tools/list"}`,
      `{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"recall","arguments":{"query":"q","type":"semantic","filters":${nested(OVER)}}}}`,
    ]) {
      const reply = await sendWebSocket(port, message);
      expect(reply).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32600 } });
    }
    expect(await sendWebSocket(port, '{"jsonrpc":"2.0","id":2,"method":"tools/list"}')).toMatchObject({ id: 2, result: { tools: expect.any(Array) } });
  }, 60_000);

  it('keeps handling ordinary requests and agent payloads as deep as recorded agent transcripts', async () => {
    const port = await startRealHttpServer();
    const recall = toolCall('{"query":"q","type":"semantic","filters":{"tags":["a"]},"limit":3}');
    const mcp = await send(port, 'POST', '/mcp', recall);
    expect({ status: mcp.statusCode, error: (JSON.parse(mcp.body) as { error?: unknown }).error }).toEqual({ status: 200, error: undefined });
    const tools = await send(port, 'POST', '/tools/recall', '{"query":"q","type":"semantic","filters":{"tags":["a"]},"limit":3}');
    expect(tools.statusCode).toBe(200);
    // 기록된 에이전트 대화 한 줄은 20겹 안팎이다. 본문 봉투를 더해도 상한 안에 든다
    const agent = await send(port, 'POST', '/api/v1/agent/sessions', sessionStart('ses-transcript-depth', nested(40)));
    expect(agent.statusCode).toBeLessThan(300);
  }, 60_000);
});
