/**
 * #1909: Skills 확장을 모르는 클라이언트가 받는 것은 확장이 들어와도 그대로여야 한다.
 * 기대값은 확장 도입 전 main 에서 한 번 뽑아 리터럴로 적었다.
 */

import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { processMcpMessage } from './message-processor.js';
import { stdioRequest } from '../../test/helpers/stdio-exchange.js';
import {
  cleanupTestDatabase,
  setupTestDatabase,
  type TestDatabaseContext,
} from '../../test/helpers/test-database.js';

const INSTRUCTIONS_SHA256 = '9496a4f44c055f2dcb7c93d18ad87f306ce08bd3ce535f523c108197ae13cf8b';

const TOOLS = [
  { name: 'remember', description: 'Save a memory for later sessions.' },
  {
    name: 'recall',
    description:
      'Search memories from earlier sessions. Use it before a task that may depend on past work.',
  },
  { name: 'feedback', description: 'recall 결과에 대해 helpful/not_helpful 피드백을 기록합니다' },
  { name: 'memory_injection', description: 'Load a short digest of related memories. Call it first when a session or a new task starts.' },
];

const SERVER_INFO = { name: 'memento-mcp-server', version: '<version>' };

const HTTP_CAPABILITIES = { tools: {}, resources: {}, prompts: {} };
const STDIO_CAPABILITIES = { tools: {}, resources: {}, prompts: {}, logging: {} };

const LEGACY_INIT_PARAMS = {
  protocolVersion: '2025-11-25',
  capabilities: {},
  clientInfo: { name: 'invariance', version: '1' },
};

type Result = Record<string, any>;

/** instructions 는 해시로 따로 고정하고, 확장 키와 릴리스마다 바뀌는 버전은 비교에서 뺀다. */
function normalize(result: unknown): { instructionsSha256: string; rest: Result } {
  const { instructions, ...rest } = structuredClone(result) as Result;
  const capabilities = rest['capabilities'] as Result;
  delete capabilities['extensions'];
  if (rest['serverInfo']) rest['serverInfo'].version = '<version>';
  const meta = rest['_meta']?.['io.modelcontextprotocol/serverInfo'];
  if (meta) meta.version = '<version>';
  return { instructionsSha256: createHash('sha256').update(instructions).digest('hex'), rest };
}

describe('Skills 확장을 모르는 클라이언트가 받는 것 (#1909)', () => {
  let ctx: TestDatabaseContext;

  beforeEach(async () => {
    ctx = await setupTestDatabase();
  });

  afterEach(async () => {
    await cleanupTestDatabase(ctx);
  });

  const http = async (method: string, params: Record<string, unknown> = {}) =>
    (await processMcpMessage({ jsonrpc: '2.0', id: 1, method, params }, ctx.db, ctx.services)).result;
  const stdio = async (era: 'legacy' | 'modern', method: string, params: Record<string, unknown> = {}) =>
    (await stdioRequest(ctx, era, method, params)).result;

  const cases: Array<{ name: string; fetch: () => Promise<unknown>; expected: Result }> = [
    {
      name: 'HTTP initialize',
      fetch: () => http('initialize', LEGACY_INIT_PARAMS),
      expected: { protocolVersion: '2025-11-25', capabilities: HTTP_CAPABILITIES, serverInfo: SERVER_INFO },
    },
    {
      name: 'HTTP server/discover',
      fetch: () => http('server/discover'),
      expected: {
        supportedVersions: ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07'],
        capabilities: HTTP_CAPABILITIES,
        _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO },
      },
    },
    {
      name: 'stdio legacy initialize',
      fetch: () => stdio('legacy', 'initialize', LEGACY_INIT_PARAMS),
      expected: { protocolVersion: '2025-11-25', capabilities: STDIO_CAPABILITIES, serverInfo: SERVER_INFO },
    },
    {
      name: 'stdio modern server/discover',
      fetch: () => stdio('modern', 'server/discover'),
      expected: {
        supportedVersions: ['2026-07-28'],
        capabilities: STDIO_CAPABILITIES,
        resultType: 'complete',
        ttlMs: 0,
        cacheScope: 'private',
        _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO },
      },
    },
  ];

  it.each(cases)('$name: instructions 바이트가 같다', async ({ fetch }) => {
    expect(normalize(await fetch()).instructionsSha256).toBe(INSTRUCTIONS_SHA256);
  }, 10_000);

  it.each(cases)('$name: 확장 키를 뺀 결과가 그대로다', async ({ fetch, expected }) => {
    expect(normalize(await fetch()).rest).toEqual(expected);
  }, 10_000);

  it.each([
    ['HTTP', () => http('tools/list')],
    ['stdio legacy', () => stdio('legacy', 'tools/list')],
    ['stdio modern', () => stdio('modern', 'tools/list')],
  ] as const)('tools/list 의 이름과 설명이 그대로다 (%s)', async (_label, fetch) => {
    const { tools } = (await fetch()) as { tools: Array<{ name: string; description: string }> };
    expect(tools.map(({ name, description }) => ({ name, description }))).toEqual(TOOLS);
  }, 10_000);
});
