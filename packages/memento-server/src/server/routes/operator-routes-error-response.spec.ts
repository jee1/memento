import express, { type Router } from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupTestDatabase, createTestMemory, setupTestDatabase } from '@memento/core/test/helpers/test-database.js';

const STUB_REASON = 'stub dependency failure';

/** 어느 속성을 따라가도 호출하면 실패하는 대역 */
const broken = vi.hoisted(() => {
  const make = (overrides: Record<string, unknown> = {}): any =>
    new Proxy(function stub() {}, {
      get: (_target, key) => {
        if (typeof key === 'string' && key in overrides) return overrides[key];
        return key === 'then' || typeof key === 'symbol' ? undefined : make();
      },
      apply: () => {
        throw new Error('stub dependency failure');
      },
    });
  return { make, enabled: { value: false } };
});

const logged = vi.hoisted(() => vi.fn());

vi.mock('@memento/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@memento/core')>();
  const failing = <T extends new (...args: any[]) => object>(Real: T) =>
    new Proxy(Real, {
      construct: (target, args) => (broken.enabled.value ? broken.make() : Reflect.construct(target, args)),
    });
  // core 안에서 남기는 로그도 같은 객체를 지나므로 메서드를 바꿔 끼운다
  Object.assign(actual.logger, { error: logged, warn: vi.fn(), info: vi.fn(), debug: vi.fn() });
  return {
    ...actual,
    getBatchScheduler: () =>
      broken.make({
        isModelMigrationRunning: () => false,
        isJobRunning: () => false,
        isManualRunnable: () => true,
      }),
    getPerformanceMonitor: () => broken.make(),
    QualityAssuranceService: failing(actual.QualityAssuranceService),
    QualityThresholdManager: failing(actual.QualityThresholdManager),
  };
});

vi.mock('../review-candidates-sse-hub.js', () => ({
  attachReviewCandidatesSse: () => {
    throw new Error('stub dependency failure');
  },
}));

const { errorHandler } = await import('../middleware/error-handler.middleware.js');
const { createAdminRouter } = await import('./admin.routes.js');
const { createApiRouter } = await import('./api.routes.js');
const { createMaintenanceRouter } = await import('./maintenance.routes.js');
const { createQualityRouter } = await import('./quality.routes.js');

async function listen(mounts: Array<[string, Router]>): Promise<{ server: Server; base: string }> {
  const app = express();
  app.use(express.json());
  for (const [path, router] of mounts) app.use(path, router);
  // try 가 없는 라우트는 실제 서버처럼 공통 errorHandler 로 간다
  app.use(errorHandler);
  const server = await new Promise<Server>((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const close = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

async function send(base: string, method: string, path: string, body?: unknown) {
  const response = await fetch(base + path, {
    method: method.toUpperCase(),
    headers: { 'content-type': 'application/json', connection: 'close' },
    ...(method === 'get' ? {} : { body: JSON.stringify(body ?? {}) }),
  });
  const text = await response.text();
  return { status: response.status, text };
}

describe('운영자 라우트의 실패 응답', () => {
  const PARAMS: Record<string, string> = {
    memory_id: 'mem_abc',
    id: '11111111-1111-4111-8111-111111111111',
    runId: 'run-1',
    jobId: 'job-1',
    project_id: 'project-1',
    relation_id: '1',
    alertId: 'alert-1',
    namespace: 'ns',
    key: 'key',
  };
  const QUERY = '?q=abc&older_than_days=1';
  const BODY = {
    memory_id: 'mem_abc',
    source_id: 'mem_abc',
    target_id: 'mem_def',
    relation_type: 'REFERENCES',
    target_provider: 'tfidf',
    jobType: 'cleanup',
    agent_id: 'agent-1',
    threshold_value: 0.5,
    threshold_type: 'min',
    all_pending: true,
    reason: 'sweep reason',
    dry_run: true,
    id: 'mem_abc',
  };

  let server: Server;
  let base: string;
  let routes: Array<{ method: string; path: string }>;

  beforeAll(async () => {
    broken.enabled.value = true;
    const db = broken.make();
    const services = broken.make();
    const mounts: Array<[string, Router]> = [
      ['/admin', createAdminRouter(db, services)],
      ['/api', createApiRouter(db, services)],
      ['/quality', createQualityRouter(db)],
    ];
    routes = mounts.flatMap(([prefix, router]) =>
      (router as any).stack
        .filter((layer: any) => layer.route)
        .flatMap((layer: any) =>
          Object.keys(layer.route.methods).map((method) => ({ method, path: prefix + layer.route.path })),
        ),
    );
    ({ server, base } = await listen(mounts));
  });

  afterAll(async () => {
    broken.enabled.value = false;
    await close(server);
  });

  beforeEach(() => logged.mockClear());

  it('등록된 라우트의 실패 응답은 정해진 문구를 쓰고 사유는 로그에 남긴다', async () => {
    const unexpected: string[] = [];
    const unlogged: string[] = [];
    let serverErrors = 0;
    for (const { method, path } of routes) {
      logged.mockClear();
      const url = path.replace(/:(\w+)/g, (_m, name: string) => PARAMS[name] ?? 'x') + QUERY;
      const { status, text } = await send(base, method, url, BODY);
      if (text.includes(STUB_REASON)) unexpected.push(`${method} ${path} ${status} ${text}`);
      if (status < 500) continue;
      serverErrors += 1;
      if (text.includes('"Internal Server Error"') && !JSON.stringify(logged.mock.calls).includes(STUB_REASON)) {
        unlogged.push(`${method} ${path}`);
      }
    }
    expect(unexpected).toEqual([]);
    expect(unlogged).toEqual([]);
    expect(routes.length).toBeGreaterThanOrEqual(80);
    expect(serverErrors).toBeGreaterThanOrEqual(60);
  });

  it('maintenance 작업 상태의 실패 문구에는 job id 가 들어간다', async () => {
    const maintenance = await listen([['/m', createMaintenanceRouter(broken.make(), broken.make())]]);
    try {
      for (const [kind, body] of [
        ['reindex', { provider: 'tfidf' }],
        ['backfill-relation-endpoints', { provider: 'tfidf' }],
      ] as const) {
        logged.mockClear();
        const accepted = JSON.parse((await send(maintenance.base, 'post', `/m/${kind}`, body)).text);
        const job = await vi.waitFor(async () => {
          const { text } = await send(maintenance.base, 'get', `/m/${kind}/${accepted.jobId}`);
          const parsed = JSON.parse(text);
          expect(parsed.status).toBe('failed');
          return { parsed, text };
        });
        expect(job.text).not.toContain(STUB_REASON);
        expect(job.parsed.error).toContain(accepted.jobId);
        const log = JSON.stringify(logged.mock.calls);
        expect(log).toContain(STUB_REASON);
        expect(log).toContain(accepted.jobId);
      }
    } finally {
      await close(maintenance.server);
    }
  });
});

describe('운영자 라우트의 입력 오류 응답', () => {
  let server: Server;
  let base: string;
  let db: Awaited<ReturnType<typeof setupTestDatabase>>;
  let memoryId: string;

  beforeAll(async () => {
    db = await setupTestDatabase();
    memoryId = createTestMemory(db, { content: 'x', type: 'semantic' });
    ({ server, base } = await listen([
      ['/admin', createAdminRouter(db, {} as never)],
      ['/quality', createQualityRouter(db)],
    ]));
  });

  afterAll(async () => {
    await close(server);
    await cleanupTestDatabase(db);
  });

  it.each([
    ['post', '/admin/relations', { source_id: 'a', target_id: 'b', relation_type: 'nope' }, 400, 'relation_type'],
    ['post', '/admin/relations/extract', { memory_id: 5 }, 400, 'memory_id'],
    ['get', '/admin/relations/mem_abc/visualize?format=bogus', undefined, 400, 'format'],
    ['post', '/admin/anchors/restore', { agent_id: 5 }, 400, '입력 검증 실패'],
    ['post', '/admin/forgetting/wipe', { retention_days: 'x' }, 400, 'retention_days'],
    ['post', '/admin/forgetting/wipe', { id: 'mem_missing', dry_run: true }, 404, 'Memory with ID mem_missing not found'],
    ['post', '/quality/measure', { measurement_type: 'nope' }, 400, 'measurement_type'],
    ['post', '/quality/measure', { namespaces: 5 }, 400, 'namespaces'],
    ['post', '/admin/embeddings/migrate', { source_provider: 'tfidf', target_provider: 'tfidf' }, 400, 'target'],
    ['post', '/admin/introspection/heal', { demote_factor: 'x' }, 400, 'demote_factor'],
  ])('%s %s 는 어느 입력이 틀렸는지 알려 준다', async (method, path, body, status, hint) => {
    // wipe 는 설정으로 꺼 두면 403 이라 켠 상태를 시험한다
    const { mementoConfig } = await import('@memento/core');
    const before = mementoConfig.wipeMemoryEnabled;
    mementoConfig.wipeMemoryEnabled = true;
    try {
      const response = await send(base, method, path.replace('mem_abc', memoryId), body);
      expect(response.status).toBe(status);
      // 도구 결과를 옮기는 라우트는 어느 칸인지를 details 에 싣는다
      const { message, details } = JSON.parse(response.text);
      expect(`${message} ${details ?? ''}`).toContain(hint);
    } finally {
      mementoConfig.wipeMemoryEnabled = before;
    }
  });
});
