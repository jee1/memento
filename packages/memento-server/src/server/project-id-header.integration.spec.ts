import http from 'node:http';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Request } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ToolContext } from '@memento/core';
import {
  cleanupTestDatabase,
  setupTestDatabase,
  type TestDatabaseContext,
} from './test/helpers/test-database.js';
import { runProjectConnect } from '../cli/project-connect.js';
import { decodeIdHeader as decodeProjectIdHeader } from './utils/id-header.js';
import { readProjectIdHeader } from './utils/project-id-header.js';
import * as auditDispatch from './audit-tool-dispatch.js';

type HttpResponse = {
  statusCode: number;
  body: string;
};

function postJson(
  port: number,
  path: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<HttpResponse> {
  const payload = JSON.stringify(body);

  return new Promise((resolve, reject) => {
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
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );

    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function mockRequest(headers: Record<string, string | undefined> = {}): Request {
  return {
    get(name: string) {
      const key = Object.keys(headers).find((h) => h.toLowerCase() === name.toLowerCase());
      return key ? headers[key] : undefined;
    },
  } as Request;
}

describe('readProjectIdHeader', () => {
  it('returns trimmed value when within max length', () => {
    expect(readProjectIdHeader(mockRequest({ 'x-memento-project-id': '  memento  ' }))).toBe('memento');
  });

  it('returns undefined for blank or over-length values', () => {
    expect(readProjectIdHeader(mockRequest({ 'x-memento-project-id': '   ' }))).toBeUndefined();
    expect(readProjectIdHeader(mockRequest({ 'x-memento-project-id': 'x'.repeat(201) }))).toBeUndefined();
    expect(readProjectIdHeader(mockRequest())).toBeUndefined();
  });
});

describe('percent-encoded project id (#2037)', () => {
  it('decodes NFC and NFD to the same id', () => {
    for (const name of ['한글'.normalize('NFC'), '한글'.normalize('NFD'), 'a% 한글']) {
      expect(decodeProjectIdHeader(encodeURIComponent(name))).toBe(name.normalize('NFC'));
    }
  });

  it('trims the decoded value', () => {
    expect(decodeProjectIdHeader('%20%ED%95%9C%20')).toBe('한');
  });

  it('keeps ASCII, raw non-ASCII, broken and control-character values as sent', () => {
    const asSent = [
      'memento', 'a%20b', '100%', '%41', '%zz', '%ED%95', '%ED%95%9C%0A', '%ED%A0%80',
      // raw UTF-8 bytes from an old client, read as latin1
      'caf\u00c3\u00a9%41', 'caf\u00c3\u00a9%20x',
      // ASCII or empty once trimmed
      '%E3%80%80memento', '%E3%80%80',
    ];
    expect(asSent.map(decodeProjectIdHeader)).toEqual(asSent);
  });

  it('applies the 200 character limit to the decoded value', () => {
    const read = (name: string) =>
      readProjectIdHeader(mockRequest({ 'x-memento-project-id': encodeURIComponent(name) }));
    expect(read('한'.repeat(200))).toBe('한'.repeat(200));
    expect(read('한'.repeat(201))).toBeUndefined();
  });
});

describe('createToolDispatcher projectId', () => {
  it('passes auditContext.projectId into ToolContext', async () => {
    let captured: ToolContext | undefined;
    const dispatch = auditDispatch.createToolDispatcher({
      execute: async (_name, _args, context) => {
        captured = context;
        return { content: [] };
      },
    });

    await dispatch(
      'remember',
      {},
      {} as never,
      {} as never,
      { transport: 'rest', projectId: 'proj-from-header' },
    );

    expect(captured?.projectId).toBe('proj-from-header');
  });

  it('passes auditContext.caller into ToolContext, and omits it when absent', async () => {
    const seen: Array<ToolContext['caller']> = [];
    const dispatch = auditDispatch.createToolDispatcher({
      execute: async (_name, _args, context) => {
        seen.push(context.caller);
        return { content: [] };
      },
    });

    await dispatch('recall', {}, {} as never, {} as never, { transport: 'mcp_http', caller: 'hook' });
    await dispatch('recall', {}, {} as never, {} as never, { transport: 'mcp_stdio' });

    expect(seen).toEqual(['hook', undefined]);
  });
});

describe('X-Memento-Project-Id integration', () => {
  let ctx: TestDatabaseContext | null = null;
  let closeServer: (() => Promise<void>) | null = null;

  async function startRealHttpServer(): Promise<number> {
    const { __test, cleanup } = await import('./http-server.js');
    __test.setTestDependencies({
      database: ctx!.db,
      serverServices: ctx!.services,
    });
    await __test.initializeServer();

    const server = __test.getServer() as http.Server;
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    closeServer = async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await cleanup();
    };

    return (server.address() as AddressInfo).port;
  }

  function projectIdForContent(content: string): string | null {
    const row = ctx!.db.prepare(
      'SELECT project_id FROM memory_item WHERE content = ?',
    ).get(content) as { project_id: string | null } | undefined;
    return row?.project_id ?? null;
  }

  beforeEach(async () => {
    vi.stubEnv('ADMIN_API_KEY', '');
    vi.stubEnv(
      'MEMENTO_API_TOKENS',
      JSON.stringify([
        { id: 'u', secret: 'secret-u-0123456789012345678901234', scopes: ['tools:invoke'] },
      ]),
    );
    vi.stubEnv('MEMENTO_OWNER_SCOPE_MODE', 'off');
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

  it('stores project_id from X-Memento-Project-Id on REST remember', async () => {
    const port = await startRealHttpServer();

    const response = await postJson(
      port,
      '/tools/remember',
      {
        content: 'header project memory',
        type: 'semantic',
      },
      {
        Authorization: 'Bearer secret-u-0123456789012345678901234',
        'X-Memento-Project-Id': 'memento',
      },
    );

    expect(response.statusCode).toBe(200);
    expect(projectIdForContent('header project memory')).toBe('memento');
  });

  it('stores one readable project_id for NFC and NFD Korean folder names written by connect project (#2037)', async () => {
    const port = await startRealHttpServer();

    for (const [label, folder] of [['nfc', '한글-저장소'.normalize('NFC')], ['nfd', '한글-저장소'.normalize('NFD')]] as const) {
      const home = await mkdtemp(join(tmpdir(), 'memento-2037-home-'));
      const root = join(await mkdtemp(join(tmpdir(), 'memento-2037-')), folder);
      await mkdir(root);
      await mkdir(join(home, '.cursor'));
      await writeFile(join(home, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { memento: { url: 'x' } } }));
      await runProjectConnect([], { cwd: root, env: { HOME: home }, git: () => undefined, claude: () => 0, write: () => {} });
      const written = JSON.parse(await readFile(join(root, '.cursor', 'mcp.json'), 'utf8'));
      const value: string = written.mcpServers.memento.headers['X-Memento-Project-Id'];

      const response = await postJson(
        port,
        '/tools/remember',
        { content: `korean folder ${label}`, type: 'semantic' },
        {
          Authorization: 'Bearer secret-u-0123456789012345678901234',
          // HTTP clients put UTF-8 bytes on the wire; Node reads them back as latin1.
          'X-Memento-Project-Id': Buffer.from(value, 'utf8').toString('latin1'),
        },
      );

      expect(response.statusCode).toBe(200);
      expect(projectIdForContent(`korean folder ${label}`)).toBe('한글-저장소');
    }
  });

  it('stores NULL project_id when header is absent', async () => {
    const port = await startRealHttpServer();

    const response = await postJson(
      port,
      '/tools/remember',
      {
        content: 'no header project memory',
        type: 'semantic',
      },
      {
        Authorization: 'Bearer secret-u-0123456789012345678901234',
      },
    );

    expect(response.statusCode).toBe(200);
    expect(projectIdForContent('no header project memory')).toBeNull();
  });

  it('ignores over-length X-Memento-Project-Id header', async () => {
    const port = await startRealHttpServer();

    const response = await postJson(
      port,
      '/tools/remember',
      {
        content: 'overlong header project memory',
        type: 'semantic',
      },
      {
        Authorization: 'Bearer secret-u-0123456789012345678901234',
        'X-Memento-Project-Id': 'x'.repeat(201),
      },
    );

    expect(response.statusCode).toBe(200);
    expect(projectIdForContent('overlong header project memory')).toBeNull();
  });

  describe('X-Memento-Caller (#1910)', () => {
    async function recallViaMcp(headers: Record<string, string>): Promise<void> {
      const port = await startRealHttpServer();
      const response = await postJson(
        port,
        '/mcp',
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'recall', arguments: { query: 'caller header probe', type: 'semantic' } },
        },
        {
          Authorization: 'Bearer secret-u-0123456789012345678901234',
          Accept: 'application/json, text/event-stream',
          ...headers,
        },
      );
      expect(response.statusCode).toBe(200);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    function callersOf(eventType: string): Array<string | undefined> {
      const rows = ctx!.db.prepare(
        'SELECT extra_data FROM telemetry_events WHERE event_type = ?',
      ).all(eventType) as Array<{ extra_data: string }>;
      return rows.map((row) => (JSON.parse(row.extra_data) as { caller?: string }).caller);
    }

    it('records caller=hook for a recall sent with the header', async () => {
      await recallViaMcp({ 'X-Memento-Caller': 'hook' });
      expect(callersOf('memory.search.requested')).toEqual(['hook']);
    });

    it.each([
      ['no header', {}],
      ['an unlisted value', { 'X-Memento-Caller': 'drop table' }],
    ])('records caller=model for %s', async (_label, headers) => {
      await recallViaMcp(headers);
      expect(callersOf('memory.search.requested')).toEqual(['model']);
    });
  });
});
