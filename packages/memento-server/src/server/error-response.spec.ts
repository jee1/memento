import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

const DETAIL = 'internal-detail-marker';

vi.mock('./routes/mcp/message-processor.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./routes/mcp/message-processor.js')>()),
  processMcpMessage: vi.fn(async () => { throw new Error('internal-detail-marker'); }),
}));

async function call(app: express.Express, path: string, init?: RequestInit) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, init);
    return { status: response.status, body: await response.text() };
  } finally {
    server.close();
  }
}

describe('오류 응답 문구', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('5xx 응답에는 내부 오류 문구와 stack 을 싣지 않는다', async () => {
    // core 를 먼저 읽는다. development 로 바꾼 뒤 처음 읽으면 저장소 .env 가 시험에 올라온다.
    const { errorHandler } = await import('./middleware/error-handler.middleware.js');
    vi.stubEnv('NODE_ENV', 'development');
    const app = express();
    app.get('/x', () => { throw new Error(DETAIL); });
    app.use(errorHandler);

    const { status, body } = await call(app, '/x');

    expect(status).toBe(500);
    expect(body).not.toContain(DETAIL);
    expect(body).not.toContain('details');
  });

  it('4xx 응답의 문구는 그대로 둔다', async () => {
    const { errorHandler } = await import('./middleware/error-handler.middleware.js');
    const app = express();
    app.get('/x', () => { throw Object.assign(new Error('limit must be positive'), { statusCode: 400 }); });
    app.use(errorHandler);

    const { status, body } = await call(app, '/x');

    expect(status).toBe(400);
    expect(body).toContain('limit must be positive');
  });

  it('문구로 짐작한 4xx 는 상태만 쓰고 문구는 싣지 않는다', async () => {
    const { errorHandler } = await import('./middleware/error-handler.middleware.js');
    const app = express();
    app.get('/x', () => { throw new Error(`file not found: ${DETAIL}`); });
    app.use(errorHandler);

    const { status, body } = await call(app, '/x');

    expect(status).toBe(404);
    expect(body).not.toContain(DETAIL);
  });

  it('MCP HTTP 처리 실패 응답에는 내부 오류 문구를 싣지 않는다', async () => {
    const { handleSseMessagePost } = await import('./routes/mcp/handlers.js');
    const written: string[] = [];
    const transport = { res: { writableEnded: false, write: (chunk: string) => written.push(chunk) } };
    const app = express();
    app.use(express.json());
    app.post('/messages', (req, res) => handleSseMessagePost(req, res, null, null, { s1: transport as never }));

    await call(app, '/messages?sessionId=s1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'tools/list' }),
    });

    expect(written.join('')).toContain('"id":0');
    expect(written.join('')).toContain('Internal error');
    expect(written.join('')).not.toContain(DETAIL);
  });

  it('strict 감사 점검 실패 응답에는 내부 오류 문구를 싣지 않는다', async () => {
    vi.stubEnv('MEMENTO_AUDIT_MODE', 'strict');
    const { createStrictAuditCoverageMiddleware } = await import('./middleware/http-audit.middleware.js');
    const database = { prepare: () => { throw new Error(DETAIL); } };
    const app = express();
    app.use((req, _res, next) => { req.programmaticAuth = { keyId: 'k1' } as never; next(); });
    app.use('/tools', createStrictAuditCoverageMiddleware({ database: database as never }), (_req, res) => { res.json({}); });

    const { status, body } = await call(app, '/tools/forget', { method: 'POST' });

    expect(status).toBe(503);
    expect(body).not.toContain(DETAIL);
  });

  it('strict 감사의 요건 부족 문구는 호출자에게 알려 준다', async () => {
    vi.stubEnv('MEMENTO_AUDIT_MODE', 'strict');
    const { createStrictAuditCoverageMiddleware } = await import('./middleware/http-audit.middleware.js');
    const app = express();
    app.use('/tools', createStrictAuditCoverageMiddleware({ database: {} as never }), (_req, res) => { res.json({}); });

    const { status, body } = await call(app, '/tools/forget', { method: 'POST' });

    expect(status).toBe(503);
    expect(body).toContain('actor');
  });

  it('router 가 status 만 단 경로 인자 해석 실패는 400 과 문구를 준다', async () => {
    const { errorHandler } = await import('./middleware/error-handler.middleware.js');
    const app = express();
    app.get('/x/:id', (_req, res) => { res.json({}); });
    app.use(errorHandler);

    const { status, body } = await call(app, '/x/%E0');

    expect(status).toBe(400);
    expect(body).toContain('Failed to decode param');
  });

  it('status 로 알린 5xx 의 문구는 싣지 않는다', async () => {
    const { errorHandler } = await import('./middleware/error-handler.middleware.js');
    const app = express();
    app.get('/x', () => { throw Object.assign(new Error(DETAIL), { status: 503 }); });
    app.use(errorHandler);

    const { status, body } = await call(app, '/x');

    expect(status).toBe(503);
    expect(body).not.toContain(DETAIL);
  });

  it('문구를 숨기는 4xx 는 상태에 맞는 고정 문구를 준다', async () => {
    const { errorHandler } = await import('./middleware/error-handler.middleware.js');
    const app = express();
    app.get('/x', () => { throw new Error(`file not found: ${DETAIL}`); });
    app.use(errorHandler);

    const { body } = await call(app, '/x');

    expect(JSON.parse(body).message).toBe('Not Found');
  });

  it('strict 감사 점검은 마운트 대소문자와 상관없이 삭제 도구를 막는다', async () => {
    vi.stubEnv('MEMENTO_AUDIT_MODE', 'strict');
    const { createStrictAuditCoverageMiddleware } = await import('./middleware/http-audit.middleware.js');
    const database = { prepare: () => { throw new Error(DETAIL); } };
    const app = express();
    app.use((req, _res, next) => { req.programmaticAuth = { keyId: 'k1' } as never; next(); });
    app.use('/tools', createStrictAuditCoverageMiddleware({ database: database as never }), (_req, res) => { res.json({}); });

    const { status } = await call(app, '/TOOLS/forget', { method: 'POST' });

    expect(status).toBe(503);
  });
});
