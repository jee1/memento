/**
 * #1909: Skills 확장을 모르는 SDK v1 클라이언트가 확장 선언이 든 서버에 붙어도 도구 목록과 remember, recall 이 그대로 된다.
 * stdio 는 MEMENTO_MCP_ERA 를 정하지 않은 기본값(dual)으로 진짜 진입점을 띄운다.
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import express from 'express';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanupTestDatabase, setupTestDatabase, type TestDatabaseContext } from './test/helpers/test-database.js';

const ENTRY = resolve('packages/memento-server/src/server/index.ts');
const TOOL_NAMES = ['feedback', 'memory_injection', 'recall', 'remember'];
const RECORD = {
  decision: 'zebracorn1909 로 길을 정한다',
  rationale: 'v1 클라이언트 회귀를 막는다',
  rejected: '확장을 끄는 것',
  failed: '',
  next_blocker: '없음',
};

function toolText(result: Awaited<ReturnType<Client['callTool']>>): string {
  expect(result.isError, JSON.stringify(result)).toBeFalsy();
  return (result.content as Array<{ text: string }>).map((part) => part.text).join('\n');
}

async function rememberAndRecall(client: Client): Promise<void> {
  toolText(await client.callTool({ name: 'remember', arguments: { type: 'episodic', record: RECORD } }));
  const recalled = toolText(
    await client.callTool({ name: 'recall', arguments: { query: 'zebracorn1909', type: 'episodic' } }),
  );
  expect(recalled).toContain('zebracorn1909');
}

async function expectToolNames(client: Client): Promise<void> {
  const { tools } = await client.listTools();
  expect(tools.map((tool) => tool.name).sort()).toEqual(TOOL_NAMES);
}

function expectSkillsExtension(client: Client): void {
  const capabilities = client.getServerCapabilities() as Record<string, unknown> | undefined;
  expect(capabilities).toMatchObject({
    tools: {},
    resources: {},
    prompts: {},
    extensions: { 'io.modelcontextprotocol/skills': {} },
  });
}

describe('SDK v1 클라이언트 호환 (#1909)', () => {
  it('stdio: 진짜 진입점에 붙어 도구를 나열하고 remember 한 것을 recall 한다', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'memento-1909-'));
    const client = new Client({ name: 'v1-compat', version: '1.0.0' });
    try {
      await client.connect(new StdioClientTransport({
        command: process.execPath,
        args: ['--import', 'tsx', ENTRY],
        cwd: resolve('.'),
        stderr: 'ignore',
        env: {
          HOME: dir,
          NODE_ENV: 'test',
          DB_PATH: join(dir, 'memory.db'),
          MEMENTO_CONFIG_DIR: dir,
          EMBEDDING_PROVIDER: 'tfidf',
          BATCH_SCHEDULER_ENABLED: 'false',
          OLLAMA_BASE_URL: 'http://127.0.0.1:1',
        },
      }));

      expectSkillsExtension(client);
      await expectToolNames(client);
      await rememberAndRecall(client);
    } finally {
      await client.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  describe('HTTP', () => {
    let ctx: TestDatabaseContext;
    let server: http.Server;
    let client: Client;

    beforeEach(async () => {
      ctx = await setupTestDatabase();
      const { createMcpRouter } = await import('./routes/mcp.routes.js');
      const app = express();
      app.use(express.json());
      app.use(createMcpRouter(ctx.db, ctx.services, {} as never));
      server = http.createServer(app);
      await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
      client = new Client({ name: 'v1-compat', version: '1.0.0' });
      const port = (server.address() as AddressInfo).port;
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
    });

    afterEach(async () => {
      await client.close();
      await new Promise<void>((resolveClose, reject) => server.close((error) => (error ? reject(error) : resolveClose())));
      await cleanupTestDatabase(ctx);
    });

    it('도구를 나열하고 remember 한 것을 recall 한다', async () => {
      expectSkillsExtension(client);
      await expectToolNames(client);
      await rememberAndRecall(client);
    }, 30_000);
  });
});
