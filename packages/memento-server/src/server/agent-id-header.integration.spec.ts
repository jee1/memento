import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  cleanupTestDatabase,
  setupTestDatabase,
  type TestDatabaseContext,
} from './test/helpers/test-database.js';

const UNBOUND = 'secret-u-0123456789012345678901234';
const BOUND = 'secret-k-0123456789012345678901234';
const AGENT = '한글에이전트';

function post(port: number, path: string, body: Record<string, unknown>, headers: Record<string, string>) {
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
          ...headers,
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

describe('X-Memento-Agent-Id with a non-ASCII agent (#2050)', () => {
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

  const ownerOf = (content: string) =>
    (ctx!.db.prepare('SELECT owner_id FROM memory_item WHERE content = ?').get(content) as { owner_id: string | null } | undefined)?.owner_id;

  beforeEach(async () => {
    vi.stubEnv('ADMIN_API_KEY', '');
    vi.stubEnv(
      'MEMENTO_API_TOKENS',
      JSON.stringify([
        { id: 'u', secret: UNBOUND, scopes: ['tools:invoke'] },
        { id: 'k', secret: BOUND, scopes: ['tools:invoke'], agent_id: AGENT },
      ]),
    );
    vi.resetModules();
    ctx = await setupTestDatabase();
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

  it('writes and audits the agent a percent-encoded header names, in NFC, over /tools and /mcp', async () => {
    const port = await startRealHttpServer();

    for (const [label, form] of [['nfc', AGENT.normalize('NFC')], ['nfd', AGENT.normalize('NFD')]] as const) {
      // /tools 는 X-Memento-Agent-Id 만 읽는다. /mcp 는 X-Agent-Id 도 읽는다
      for (const [path, name] of [['/tools', 'X-Memento-Agent-Id'], ['/mcp', 'X-Memento-Agent-Id'], ['/mcp', 'X-Agent-Id']] as const) {
        const headers = { Authorization: `Bearer ${UNBOUND}`, [name]: encodeURIComponent(form) };
        const content = `agent header ${path} ${label} ${name}`;
        const response = path === '/tools'
          ? await post(port, '/tools/remember', { content, type: 'semantic' }, headers)
          : await post(port, '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'remember', arguments: { content, type: 'semantic' } } }, headers);
        expect({ label, path, name, status: response.statusCode, owner: ownerOf(content) }).toEqual({ label, path, name, status: 200, owner: AGENT });
      }
    }
    const agents = (ctx!.db.prepare(`SELECT DISTINCT agent_id FROM audit_log WHERE tool_or_endpoint LIKE '%remember%'`).all() as Array<{ agent_id: string | null }>)
      .map((row) => row.agent_id);
    expect(agents).toEqual([AGENT]);
  });

  it('lets a token bound to a non-ASCII agent send its own agent percent-encoded, and refuses another', async () => {
    const port = await startRealHttpServer();
    const call = (agentHeader: string, content: string) =>
      post(port, '/tools/remember', { content, type: 'semantic' }, { Authorization: `Bearer ${BOUND}`, 'X-Memento-Agent-Id': agentHeader });

    for (const form of [AGENT.normalize('NFC'), AGENT.normalize('NFD')]) {
      const content = `bound agent ${form.length}`;
      expect((await call(encodeURIComponent(form), content)).statusCode).toBe(200);
      expect(ownerOf(content)).toBe(AGENT);
    }
    expect((await call(encodeURIComponent('다른에이전트'), 'bound other')).statusCode).toBe(403);
    expect(ownerOf('bound other')).toBeUndefined();
  });
});
