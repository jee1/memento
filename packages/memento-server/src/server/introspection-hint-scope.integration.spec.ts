import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  cleanupTestDatabase,
  setupTestDatabase,
  type TestDatabaseContext,
} from './test/helpers/test-database.js';

const SECRET_AGENT = 'secret-a-0123456789012345678901234';
const SECRET_PROJECT = 'secret-p-0123456789012345678901234';
const SECRET_UNBOUND = 'secret-u-0123456789012345678901234';

function postJson(port: number, path: string, body: Record<string, unknown>, token: string) {
  const payload = JSON.stringify(body);
  return new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          Connection: 'close',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${token}`,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({ statusCode: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

describe('recall introspection_hint follows the caller scope', () => {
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
    vi.stubEnv(
      'MEMENTO_API_TOKENS',
      JSON.stringify([
        { id: 'a', secret: SECRET_AGENT, scopes: ['tools:invoke'], agent_id: 'agent-a' },
        { id: 'p', secret: SECRET_PROJECT, scopes: ['tools:invoke'], project_id: 'proj-a' },
        { id: 'u', secret: SECRET_UNBOUND, scopes: ['tools:invoke'] },
      ]),
    );
    vi.resetModules();
    ctx = await setupTestDatabase();
    const insert = ctx.db.prepare(`
      INSERT INTO memory_item (id, type, content, importance, privacy_scope, owner_id, project_id, created_at, is_deleted)
      VALUES (?, 'semantic', ?, 0.8, 'private', ?, ?, CURRENT_TIMESTAMP, 0)
    `);
    insert.run('mem-hint-a', 'introspection scope probe alpha', 'agent-a', null);
    insert.run('mem-hint-p', 'introspection scope probe project', null, 'proj-a');
    insert.run('mem-hint-other', 'introspection scope probe other', 'agent-b', 'proj-b');
    ctx.services.introspectionScanCache!.set(
      {
        lowConfidenceMemoryIds: ['mem-hint-other'],
        highFailureMemoryIds: [],
        lowConfidenceTotal: 7654321,
        highFailureTotal: 87,
        truncated: false,
        summary: '저신뢰 메모리 7654321건, 고실패 메모리 87건.',
      },
      '2026-12-14T00:00:00.000Z',
    );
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

  async function mcpCall(port: number, token: string, method: string, params: Record<string, unknown>) {
    const response = await postJson(port, '/mcp', { jsonrpc: '2.0', id: 1, method, params }, token);
    expect(response.statusCode, response.body).toBe(200);
    return response.body;
  }

  async function recallAs(port: number, token: string): Promise<{ raw: string; result: Record<string, unknown> }> {
    const raw = await mcpCall(port, token, 'tools/call', {
      name: 'recall',
      arguments: { query: 'introspection scope probe', type: 'semantic', limit: 10, enable_hybrid: false },
    });
    const json = raw.trimStart().startsWith('{')
      ? raw
      : raw.split('\n').find((line) => line.startsWith('data: '))!.slice('data: '.length);
    const rpc = JSON.parse(json) as { result: { content: Array<{ text: string }> } };
    return { raw, result: JSON.parse(rpc.result.content[0].text) as Record<string, unknown> };
  }

  function expectNoScanValues(raw: string): void {
    expect(raw).not.toContain('7654321');
    expect(raw).not.toContain('2026-12-14T00:00:00.000Z');
  }

  it.each([
    ['agent', SECRET_AGENT, 'mem-hint-a'],
    ['project', SECRET_PROJECT, 'mem-hint-p'],
  ])('%s-bound token gets no introspection_hint on recall', async (_label, token, ownId) => {
    const port = await startRealHttpServer();
    const { raw, result } = await recallAs(port, token);
    expect(result.items).toEqual([expect.objectContaining({ id: ownId })]);
    expect(result).not.toHaveProperty('introspection_hint');
    expectNoScanValues(raw);
  });

  it.each([
    ['agent', SECRET_AGENT, 'introspection scope probe alpha'],
    ['project', SECRET_PROJECT, 'introspection scope probe project'],
  ])('%s-bound token sees no scan values in memory_injection', async (_label, token, ownContent) => {
    const port = await startRealHttpServer();
    const args = { query: 'introspection scope probe' };
    for (const raw of [
      await mcpCall(port, token, 'tools/call', { name: 'memory_injection', arguments: args }),
      await mcpCall(port, token, 'prompts/call', { name: 'memory_injection', arguments: args }),
    ]) {
      expect(raw).toContain(ownContent);
      expectNoScanValues(raw);
    }
  });

  it.each([
    ['agent', SECRET_AGENT],
    ['project', SECRET_PROJECT],
  ])('%s-bound token cannot read get_introspection_summary', async (_label, token) => {
    const port = await startRealHttpServer();
    const raw = await mcpCall(port, token, 'tools/call', { name: 'get_introspection_summary', arguments: {} });
    expect(raw).toContain('not available to agent- or project-bound API tokens');
    expect(raw).not.toContain('mem-hint-other');
    expectNoScanValues(raw);
  });

  it('unbound token keeps the introspection_hint', async () => {
    const port = await startRealHttpServer();
    const { result } = await recallAs(port, SECRET_UNBOUND);
    expect(result.introspection_hint).toMatchObject({
      low_confidence_count: 7654321,
      high_failure_count: 87,
      scanned_at: '2026-12-14T00:00:00.000Z',
    });
  });
});
