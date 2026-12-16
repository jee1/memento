import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupTestDatabase, createTestMemory, setupTestDatabase } from '@memento/core/test/helpers/test-database.js';

const logged = vi.hoisted(() => vi.fn());

vi.mock('@memento/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@memento/core')>();
  return { ...actual, logger: { ...actual.logger, error: logged, warn: vi.fn(), info: vi.fn(), debug: vi.fn() } };
});

const { initializeServices, mementoConfig, shutdownServices } = await import('@memento/core');
const { createToolDispatcher } = await import('./audit-tool-dispatch.js');
const { createToolsRouter } = await import('./routes/tools.routes.js');
const { handleStreamableMcpPost } = await import('./routes/mcp/handlers.js');
const { processMcpMessage } = await import('./routes/mcp/message-processor.js');
const { MODERN_PROTOCOL_VERSION, modernMeta, stdioRequest } = await import('./test/helpers/stdio-exchange.js');

let db: Awaited<ReturnType<typeof setupTestDatabase>>;
let server: Server;
let services: Awaited<ReturnType<typeof initializeServices>>;
let base: string;
/** 인증 미들웨어가 채우는 값. 시험마다 바꾼다 */
let boundAgentId: string | undefined;

beforeAll(async () => {
  db = await setupTestDatabase();
  services = await initializeServices(db);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (boundAgentId) {
      req.programmaticAuth = { keyId: 'k', agentId: boundAgentId, scopes: ['tools:invoke', 'memory:read', 'memory:write'] } as never;
    }
    next();
  });
  app.use('/tools', createToolsRouter(db, services));
  server = await new Promise<Server>((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await shutdownServices(services);
  await cleanupTestDatabase(db);
});

beforeEach(() => {
  boundAgentId = undefined;
  logged.mockClear();
});

async function call(name: string, args: Record<string, unknown>) {
  const response = await fetch(`${base}/tools/${name}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', connection: 'close' },
    body: JSON.stringify(args),
  });
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

function memory(set?: string): string {
  const id = createTestMemory(db, { content: 'x', type: 'semantic' });
  if (set) db.prepare(`UPDATE memory_item SET ${set} WHERE id = ?`).run(id);
  return id;
}

describe('도구 실패 응답', () => {
  it('타입이 없는 오류는 정해진 문구로 답하고 사유는 로그에 남긴다', async () => {
    const dispatch = createToolDispatcher({
      execute: async () => {
        throw new Error('stub dependency failure');
      },
    });
    const error = await dispatch('recall', { query: 'x' }, db, {} as never, { transport: 'mcp_stdio' }).catch(
      (caught: any) => caught,
    );

    expect(error).toMatchObject({ code: -32603, protocolMessage: 'Internal error', data: 'Internal Server Error' });
    expect(JSON.stringify(logged.mock.calls)).toContain('stub dependency failure');
  });

  it.each(['forget', 'pin', 'unpin'])('%s 는 범위 밖 기억과 없는 기억에 같은 404 를 준다', async (tool) => {
    const id = memory('pinned = 1');
    boundAgentId = 'agent-1';

    const outOfScope = await call(tool, { id });
    const absent = await call(tool, { id: 'mem_absent' });

    expect(outOfScope.status).toBe(404);
    expect(absent.status).toBe(404);
    const strip = (body: Record<string, any>, target: string) => JSON.stringify(body).replaceAll(target, 'ID');
    expect(strip(outOfScope.body, id)).toBe(strip(absent.body, 'mem_absent'));
    expect(outOfScope.body.message).toContain('not found');
  });

  it.each(['forget', 'pin', 'unpin'])('%s 배치도 범위 밖 기억과 없는 기억의 사유가 같다', async (tool) => {
    const id = memory('pinned = 1');
    boundAgentId = 'agent-1';

    const { status, body } = await call(tool, { batch: [id, 'mem_absent'] });

    expect(status).toBe(200);
    const [first, second] = body.result.batch_result.failed;
    expect(first.error.replace(id, 'ID')).toBe(second.error.replace('mem_absent', 'ID'));
  });

  it.each([
    ['forget', () => ({ id: memory(), hard: true }), 400, 'confirm=true'],
    ['forget', () => ({ id: memory('pinned = 1') }), 400, '핀을 해제'],
    ['forget', () => ({ id: memory(), reason: 'x'.repeat(600) }), 400, '500자'],
    ['pin', () => ({ id: memory('is_deleted = 1') }), 400, 'is deleted'],
    ['unpin', () => ({ id: memory('pinned = 1, importance = 0.95') }), 400, 'confirm=true'],
    ['set_anchor', () => ({ agent_id: 'a1', slot: 'Z', memory_id: 'mem_absent' }), 400, 'Slot must be'],
    ['set_anchor', () => ({ agent_id: 'a1', slot: 'A', memory_id: 'mem_absent' }), 404, 'mem_absent'],
    ['search_local', () => ({ agent_id: 'a1', slot: 'B' }), 404, 'Anchor not found'],
    ['get_memory_neighbors', () => ({ memory_id: 'mem_absent' }), 404, 'mem_absent'],
    ['get_memory_neighbors', () => ({ memory_id: 'mem_absent', limit: 999 }), 400, 'limit'],
    ['memory_injection', () => ({ query: 'x', memory_types: ['core'] }), 400, 'memory_types'],
    ['wipe_memory', () => ({ id: 'mem_absent', dry_run: true }), 404, 'mem_absent'],
  ] as const)('%s 는 호출자가 고칠 문구를 돌려준다 (%#)', async (tool, args, status, hint) => {
    const before = mementoConfig.wipeMemoryEnabled;
    mementoConfig.wipeMemoryEnabled = true;
    try {
      const response = await call(tool, args());
      expect(response.status).toBe(status);
      expect(response.body.message).toContain(hint);
    } finally {
      mementoConfig.wipeMemoryEnabled = before;
    }
  });

  it('remember_procedure 는 입력 검증 사유를 알려 준다', async () => {
    const { body } = await call('remember_procedure', { content: 'x', tags: 'deploy' });
    const text = JSON.stringify(body);

    expect(text).toContain('save_failed');
    expect(text).toContain('tags');
    expect(text).not.toContain('Internal Server Error');
  });

  it('설정으로 꺼 둔 wipe 는 403 이다', async () => {
    const before = mementoConfig.wipeMemoryEnabled;
    mementoConfig.wipeMemoryEnabled = false;
    try {
      const response = await call('wipe_memory', { id: 'mem_absent', dry_run: true });
      expect(response.status).toBe(403);
      expect(response.body.message).toContain('disabled by configuration');
    } finally {
      mementoConfig.wipeMemoryEnabled = before;
    }
  });

  it('core 기억의 같은 key 저장은 400 과 key 를 알려 준다', async () => {
    await call('remember', { type: 'core', key: 'dup-key', value: 'v1' });
    const response = await call('remember', { type: 'core', key: 'dup-key', value: 'v2' });

    expect(response.status).toBe(400);
    expect(response.body.message).toContain('dup-key');
  });

  it('없는 id 호출은 REST 만 404 이고 JSON-RPC 코드는 네 경로가 모두 -32602 다', async () => {
    const params = { name: 'pin', arguments: { id: 'mem_absent' } };
    const request = { jsonrpc: '2.0' as const, id: 1, method: 'tools/call', params };

    const rest = await call('pin', params.arguments);
    const legacy = await processMcpMessage(request, db, services);

    const modern = { status: 200, body: undefined as any };
    const res = {
      setHeader: () => res,
      type: () => res,
      getHeader: () => undefined,
      status: (code: number) => {
        modern.status = code;
        return res;
      },
      json: (body: unknown) => {
        modern.body = body;
        return res;
      },
      end: () => res,
    };
    const headers: Record<string, string> = {
      'mcp-protocol-version': MODERN_PROTOCOL_VERSION,
      'mcp-method': 'tools/call',
      'mcp-name': 'pin',
    };
    await handleStreamableMcpPost(
      {
        body: { ...request, params: { ...params, _meta: modernMeta() } },
        headers,
        query: {},
        header: (name: string) => headers[name.toLowerCase()],
        get: (name: string) => headers[name.toLowerCase()],
      } as never,
      res as never,
      db,
      services,
    );

    const ctx = { db, services } as never;
    const stdioLegacy = await stdioRequest(ctx, 'legacy', 'tools/call', params);
    const stdioModern = await stdioRequest(ctx, 'modern', 'tools/call', params);

    expect([rest.status, rest.body.code]).toEqual([404, -32602]);
    expect(legacy.error?.code).toBe(-32602);
    expect([modern.status, modern.body?.error?.code]).toEqual([400, -32602]);
    expect((stdioLegacy as any).error?.code).toBe(-32602);
    expect((stdioModern as any).error?.code).toBe(-32602);
  });
});
