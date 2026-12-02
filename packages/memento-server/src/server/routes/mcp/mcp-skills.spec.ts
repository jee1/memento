/**
 * #1909: MCP Skills 확장(io.modelcontextprotocol/skills)을 HTTP, stdio(legacy, modern) 세 길로 같게 서빙한다.
 */

import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { processMcpMessage } from './message-processor.js';
import { MODERN_PROTOCOL_VERSION, modernMeta, stdioRequest } from '../../test/helpers/stdio-exchange.js';
import {
  cleanupTestDatabase,
  setupTestDatabase,
  type TestDatabaseContext,
} from '../../test/helpers/test-database.js';

const EXTENSION_ID = 'io.modelcontextprotocol/skills';
const SKILL_URI = 'skill://memento-usage/SKILL.md';
const UNKNOWN_URI = 'skill://nope/SKILL.md';

const LEGACY_INIT_PARAMS = {
  protocolVersion: '2025-11-25',
  capabilities: {},
  clientInfo: { name: 'skills-spec', version: '1' },
};

interface Reply {
  result?: any;
  error?: { code: number; message: string };
}

type Surface = 'http' | 'stdio legacy' | 'stdio modern';
const SURFACES: Surface[] = ['http', 'stdio legacy', 'stdio modern'];

function parseFrontmatter(text: string): Record<string, string> {
  const lines = text.split('\n');
  const end = lines.indexOf('---', 1);
  expect(lines[0]).toBe('---');
  expect(end).toBeGreaterThan(0);
  return Object.fromEntries(
    lines.slice(1, end).map((line) => {
      const [key = '', ...rest] = line.split(': ');
      const value = rest.join(': ');
      return [key, value.startsWith('"') ? (JSON.parse(value) as string) : value];
    }),
  );
}

const sha256 = (text: string) => `sha256:${createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')}`;

describe('MCP Skills 확장 (#1909)', () => {
  let ctx: TestDatabaseContext;

  beforeEach(async () => {
    ctx = await setupTestDatabase();
  });

  afterEach(async () => {
    await cleanupTestDatabase(ctx);
  });

  async function call(surface: Surface, method: string, params: Record<string, unknown> = {}): Promise<Reply> {
    if (surface === 'http') {
      return processMcpMessage({ jsonrpc: '2.0', id: 1, method, params }, ctx.db, ctx.services);
    }
    return stdioRequest(ctx, surface === 'stdio legacy' ? 'legacy' : 'modern', method, params);
  }

  describe.each(SURFACES)('%s', (surface) => {
    it('능력에 확장을 빈 객체로 선언한다', async () => {
      const reply = surface === 'stdio legacy'
        ? await call(surface, 'initialize', LEGACY_INIT_PARAMS)
        : await call(surface, 'server/discover');
      expect(reply.result.capabilities.extensions[EXTENSION_ID]).toEqual({});
      expect(reply.result.capabilities.resources).toEqual({});
    }, 10_000);

    it('skills/list 가 memento-usage 하나를 캐시 힌트와 함께 돌려준다', async () => {
      const { result } = await call(surface, 'skills/list');
      expect(result.resultType).toBe('complete');
      expect(typeof result.ttlMs).toBe('number');
      expect(['public', 'private']).toContain(result.cacheScope);
      expect(result.skills.map((skill: { uri: string }) => skill.uri)).toEqual([SKILL_URI]);
    }, 10_000);

    it('resources/read 본문이 목록의 digest, size, frontmatter 와 맞는다', async () => {
      const [skill] = (await call(surface, 'skills/list')).result.skills;
      const { result } = await call(surface, 'resources/read', { uri: skill.uri });
      const [content] = result.contents;

      expect(content.uri).toBe(skill.uri);
      expect(content.mimeType).toBe('text/markdown');
      expect(skill.resources).toEqual([
        { uri: skill.uri, digest: sha256(content.text), size: Buffer.byteLength(content.text, 'utf8') },
      ]);
      expect(parseFrontmatter(content.text)).toEqual(skill.frontmatter);
      const name = skill.uri.split('/').at(-2);
      expect(name).toBe(skill.frontmatter.name);
      expect(name).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    }, 10_000);

    it('skills/get 이 목록 항목과 같은 항목을 돌려준다', async () => {
      const [skill] = (await call(surface, 'skills/list')).result.skills;
      const { result } = await call(surface, 'skills/get', { uri: SKILL_URI });
      expect(result.resultType).toBe('complete');
      expect(typeof result.ttlMs).toBe('number');
      expect(result.skill).toEqual(skill);
    }, 10_000);

    it.each(['skills/get', 'resources/read'])('%s 에 없는 스킬을 주면 -32602 다', async (method) => {
      const reply = await call(surface, method, { uri: UNKNOWN_URI });
      expect(reply.error?.code).toBe(-32602);
    }, 10_000);

    it('skills/list 는 한 페이지뿐이라 cursor 가 오면 -32602 다', async () => {
      const reply = await call(surface, 'skills/list', { cursor: 'stale' });
      expect(reply.error?.code).toBe(-32602);
    }, 10_000);
  });

  it('돌려준 항목을 호출자가 고쳐도 다음 응답은 그대로다', async () => {
    const first = (await processMcpMessage({ jsonrpc: '2.0', id: 1, method: 'skills/list' }, null, null)).result as {
      skills: Array<{ frontmatter: { description: string } }>;
    };
    const before = structuredClone(first.skills);
    try {
      first.skills[0]!.frontmatter.description = 'changed';
    } catch {
      // 얼린 객체에 쓰면 strict 모드에서 TypeError 가 난다
    }
    const again = (await processMcpMessage({ jsonrpc: '2.0', id: 2, method: 'skills/list' }, null, null)).result as {
      skills: unknown[];
    };
    expect(again.skills).toEqual(before);
  });

  it('세 길이 skills/list 항목과 SKILL.md 본문을 바이트까지 같게 돌려준다', async () => {
    const seen = await Promise.all(
      SURFACES.map(async (surface) => ({
        skills: (await call(surface, 'skills/list')).result.skills,
        text: (await call(surface, 'resources/read', { uri: SKILL_URI })).result.contents[0].text,
        cacheHint: await call(surface, 'resources/read', { uri: SKILL_URI }).then(({ result }) => ({
          ttlMs: result.ttlMs,
          cacheScope: result.cacheScope,
        })),
      })),
    );
    expect(seen[0]!.cacheHint).toEqual({ ttlMs: 300_000, cacheScope: 'public' });
    expect(seen[1]).toEqual(seen[0]);
    expect(seen[2]).toEqual(seen[0]);
  }, 20_000);

  it('HTTP 은 DB 없이도 스킬을 읽고, 없는 스킬은 DB 점검보다 먼저 -32602 로 거절한다', async () => {
    const read = (uri: string) =>
      processMcpMessage({ jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri } }, null, null);
    expect((await read(SKILL_URI)).result).toMatchObject({ contents: [{ uri: SKILL_URI }] });
    expect((await read(UNKNOWN_URI)).error?.code).toBe(-32602);
  });

  it('HTTP skills/get 은 uri 가 빠지면 -32602 다', async () => {
    const reply = await processMcpMessage({ jsonrpc: '2.0', id: 1, method: 'skills/get', params: {} }, null, null);
    expect(reply.error?.code).toBe(-32602);
  });

  describe('실제 라우터의 modern 길 (헤더 검사와 응답 봉투)', () => {
    let port: number;
    let server: http.Server;

    beforeEach(async () => {
      const { createMcpRouter } = await import('../mcp.routes.js');
      const app = express();
      app.use(express.json());
      app.use(createMcpRouter(null, null, {} as never));
      server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      port = (server.address() as AddressInfo).port;
    });

    afterEach(async () => {
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    });

    async function modernPost(method: string, params: Record<string, unknown>, name?: string) {
      const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': MODERN_PROTOCOL_VERSION,
          'Mcp-Method': method,
          ...(name ? { 'Mcp-Name': name } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: modernMeta() } }),
      });
      return { status: response.status, body: (await response.json()) as Reply };
    }

    it('skills/list 와 skills/get 이 resultType 과 캐시 힌트를 싣는다', async () => {
      const list = await modernPost('skills/list', {});
      expect(list.status).toBe(200);
      expect(list.body.result).toMatchObject({ resultType: 'complete', ttlMs: 300_000, cacheScope: 'public' });
      expect(list.body.result.skills.map((skill: { uri: string }) => skill.uri)).toEqual([SKILL_URI]);

      const get = await modernPost('skills/get', { uri: SKILL_URI });
      expect(get.body.result).toMatchObject({ resultType: 'complete', ttlMs: 300_000, cacheScope: 'public' });
      expect(get.body.result.skill).toEqual(list.body.result.skills[0]);
    });

    it('resources/read 가 SKILL.md 본문을 돌려주고 없는 스킬은 400 -32602 다', async () => {
      const ok = await modernPost('resources/read', { uri: SKILL_URI }, SKILL_URI);
      expect(ok.status).toBe(200);
      expect(ok.body.result).toMatchObject({ resultType: 'complete', ttlMs: 300_000, cacheScope: 'public' });
      expect(ok.body.result.contents[0].text.startsWith('---\nname: memento-usage\n')).toBe(true);

      const missing = await modernPost('resources/read', { uri: UNKNOWN_URI }, UNKNOWN_URI);
      expect(missing.status).toBe(400);
      expect(missing.body.error?.code).toBe(-32602);
    });
  });
});
