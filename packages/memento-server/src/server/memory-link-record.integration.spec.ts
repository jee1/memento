/**
 * MEMENTO_MEMORY_LINK=record 의 물음과 link_memory 가 토큰의 범위와 권한을 따르는지 실제 요청으로 확인한다.
 */
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOCAL_EMBEDDING_MODEL } from '../../../memento-core/src/shared/config/embedding-models.js';
import { cleanupTestDatabase, setupTestDatabase, type TestDatabaseContext } from './test/helpers/test-database.js';

const A = 'memory-link-record-agent-a-0123456789';
const B = 'memory-link-record-agent-b-0123456789';
const W = 'memory-link-record-write-a-0123456789';
const R = 'memory-link-record-read-a-0123456789';

const FIRST = '#1234 창고 이전 첫째 기록. 짐을 절반 옮겼다.';
const SECOND = '#1234 창고 이전 둘째 기록. 남은 짐을 모두 옮겨 끝냈다.';
/** 답의 칸은 여기 한 곳에만 적는다 */
const ANSWER = { earlier_target: '표식앞대상QZA', target: '표식새대상QZB', link: true };

let ctx: TestDatabaseContext | null = null;
let port = 0;
let closeServer: (() => Promise<void>) | null = null;

// '둘째' 글은 첫째와 코사인 0.8 로 겹친다
function mockEmbeddingResult(text: string) {
  const embedding = new Array(LOCAL_EMBEDDING_MODEL.dimensions).fill(0);
  if (text.includes('둘째')) {
    embedding[0] = 0.8;
    embedding[1] = 0.6;
  } else {
    embedding[0] = 1;
  }
  return { embedding, model: LOCAL_EMBEDDING_MODEL.storedName, usage: { prompt_tokens: 1, total_tokens: 1 } };
}

async function startServer(memoryLink: string): Promise<void> {
  vi.stubEnv('MEMENTO_MEMORY_LINK', memoryLink);
  vi.resetModules();
  ctx = await setupTestDatabase();
  await ctx.services.batchScheduler?.stop();
  const unified = ctx.services.embeddingService!.getUnifiedEmbeddingService();
  vi.spyOn(unified, 'generateEmbedding').mockImplementation(async (text: string) => mockEmbeddingResult(text));
  vi.spyOn(unified, 'embedQuery').mockImplementation(async (text: string) => mockEmbeddingResult(text));
  vi.spyOn(unified, 'getCurrentProviderName').mockReturnValue('minilm');
  vi.spyOn(ctx.services.embeddingService!, 'isAvailable').mockReturnValue(true);
  const { __test, cleanup } = await import('./http-server.js');
  __test.setTestDependencies({ database: ctx.db, serverServices: ctx.services });
  await __test.initializeServer();
  const server = __test.getServer() as http.Server;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  closeServer = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await cleanup();
  };
}

async function stopServer(): Promise<void> {
  await closeServer?.();
  closeServer = null;
  await cleanupTestDatabase(ctx);
  ctx = null;
}

beforeEach(async () => {
  vi.stubEnv('ADMIN_API_KEY', '');
  vi.stubEnv('MEMENTO_TOOLSET', 'core');
  vi.stubEnv('MEMENTO_API_TOKENS', JSON.stringify([
    { id: 'a', secret: A, scopes: ['tools:invoke'], agent_id: 'agent-a', project_id: 'proj-a' },
    { id: 'b', secret: B, scopes: ['tools:invoke'], agent_id: 'agent-b', project_id: 'proj-a' },
    { id: 'w', secret: W, scopes: ['tools:write'], agent_id: 'agent-a', project_id: 'proj-a' },
    { id: 'r', secret: R, scopes: ['tools:read'], agent_id: 'agent-a', project_id: 'proj-a' },
  ]));
  await startServer('record');
});

afterEach(async () => {
  await stopServer();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

interface RpcReply {
  /** 응답 본문 전체 */
  text: string;
  result?: { content?: Array<{ text: string }>; tools?: Array<{ name: string }> };
  error?: { code: number; message: string; data?: unknown };
}

async function rpc(token: string, method: string, params: unknown): Promise<RpcReply> {
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const text = await response.text();
  const data = text.split('\n').find((line) => line.startsWith('data:'));
  return { ...(JSON.parse(data ? data.slice('data:'.length) : text) as Omit<RpcReply, 'text'>), text };
}

const tool = (token: string, name: string, args: unknown) => rpc(token, 'tools/call', { name, arguments: args });

async function remember(token: string, content: string) {
  const reply = await tool(token, 'remember', { type: 'episodic', content, project_id: 'proj-a' });
  const body = JSON.parse(reply.result!.content![0]!.text) as {
    memory_id: string;
    link_question?: { earlier_id: string; question: string };
  };
  await vi.waitFor(
    () => {
      const row = ctx!.db.prepare('SELECT 1 AS ok FROM memory_embedding WHERE memory_id = ?').get(body.memory_id);
      if (!row) throw new Error(`임베딩이 아직 없다: ${body.memory_id}`);
    },
    { timeout: 5000, interval: 50 },
  );
  return { ...body, raw: reply.text };
}

const link = (token: string, memoryId: string, earlierId: string, over: Record<string, unknown> = {}) =>
  tool(token, 'link_memory', { memory_id: memoryId, earlier_id: earlierId, ...ANSWER, ...over });

const succeeded = (reply: RpcReply): boolean =>
  (JSON.parse(reply.result!.content![0]!.text) as { success: boolean }).success;

const toolNames = async (token: string): Promise<string[]> =>
  (await rpc(token, 'tools/list', {})).result!.tools!.map((entry) => entry.name);

describe('link_memory 의 범위와 권한', () => {
  it('저장한 agent 가 답하면 성공하고 두 기록의 owner 가 그 agent 다', async () => {
    const first = await remember(A, FIRST);
    const second = await remember(A, SECOND);
    expect(second.link_question?.earlier_id).toBe(first.memory_id);
    expect(second.link_question?.question).toContain(FIRST);

    expect(succeeded(await link(A, second.memory_id, first.memory_id))).toBe(true);

    await vi.waitFor(() => {
      expect(ctx!.db.prepare(
        "SELECT event_type, owner_id FROM telemetry_events WHERE event_type LIKE 'memory.link.%' ORDER BY event_type",
      ).all()).toEqual([
        { event_type: 'memory.link.asked', owner_id: 'agent-a' },
        { event_type: 'memory.link.judged', owner_id: 'agent-a' },
      ]);
    });
  }, 60_000);

  it('다른 agent 의 앞 기억은 묻지 않는다', async () => {
    await remember(A, FIRST);
    const second = await remember(B, SECOND);
    expect(second).not.toHaveProperty('link_question');
    expect(second.raw).not.toContain('첫째 기록');
  }, 60_000);

  it('남의 id 와 없는 id 의 응답이 글자까지 같다', async () => {
    const first = await remember(A, FIRST);
    const second = await remember(A, SECOND);

    const others = await link(B, second.memory_id, first.memory_id);
    const missing = await link(B, 'mem_does-not-exist', 'mem_does-not-exist-either');

    expect(others.result ?? others.error).toBeDefined();
    expect(JSON.stringify({ result: others.result, error: others.error }))
      .toBe(JSON.stringify({ result: missing.result, error: missing.error }));
    expect(others.text).toContain('memory pair not found');
    // 같은 짝을 주인은 답할 수 있다
    expect(succeeded(await link(A, second.memory_id, first.memory_id))).toBe(true);
  }, 60_000);

  it('쓰기만 되는 토큰의 저장에는 물음과 앞 본문이 없다', async () => {
    await remember(A, FIRST);
    const second = await remember(W, SECOND);
    expect(second).not.toHaveProperty('link_question');
    expect(second.raw).not.toContain('첫째 기록');
    expect(second.raw).not.toContain('짐을 절반');
  }, 60_000);

  it('목록에 link_memory 가 보이고 읽기만 되는 토큰의 호출은 거절된다', async () => {
    const first = await remember(A, FIRST);
    const second = await remember(A, SECOND);
    expect(await toolNames(A)).toContain('link_memory');

    const reply = await link(R, second.memory_id, first.memory_id);

    expect(reply.error?.code).toBe(-32003);
    expect(reply.result).toBeUndefined();
  }, 60_000);

  it('너무 긴 대상은 -32602 이고 응답과 서버 로그에 그 글이 없다', async () => {
    const first = await remember(A, FIRST);
    const second = await remember(A, SECOND);
    const spies = [
      ...(['log', 'info', 'warn', 'error', 'debug'] as const).map((method) => vi.spyOn(console, method)),
      vi.spyOn(process.stderr, 'write'),
      vi.spyOn(process.stdout, 'write'),
    ];

    const reply = await link(A, second.memory_id, first.memory_id, { target: '비밀대상'.repeat(251).slice(0, 1001) });
    const logged = spies.flatMap((spy) => spy.mock.calls).flat()
      .map((value) => (value instanceof Error ? `${value.message} ${value.stack}` : String(JSON.stringify(value) ?? value)));
    for (const spy of spies) spy.mockRestore();

    expect(reply.error?.code).toBe(-32602);
    expect(reply.text).not.toContain('비밀대상');
    expect(logged.join('\n')).not.toContain('비밀대상');
  }, 60_000);

  it('기능을 끄면 link_memory 가 목록에 없고 호출은 모르는 도구 오류다', async () => {
    await stopServer();
    await startServer('');

    expect(await toolNames(A)).not.toContain('link_memory');
    const reply = await link(A, 'mem_does-not-exist', 'mem_does-not-exist-either');
    expect(reply.error?.code).toBe(-32601);
  }, 60_000);
});
