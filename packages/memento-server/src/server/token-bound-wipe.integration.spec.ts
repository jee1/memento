import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  cleanupTestDatabase,
  setupTestDatabase,
  type TestDatabaseContext,
} from './test/helpers/test-database.js';

type HttpResponse = { statusCode: number; body: string };

function request(
  port: number,
  method: 'GET' | 'POST',
  path: string,
  secret: string,
  body?: Record<string, unknown>,
): Promise<HttpResponse> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        headers: {
          Authorization: `Bearer ${secret}`,
          Connection: 'close',
          ...(payload === undefined
            ? {}
            : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({ statusCode: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

const SECRET_BOUND = 'secret-bound-admin-0123456789012345';
const SECRET_OPERATOR = 'secret-operator-0123456789012345678';
const SECRET_PROJECT = 'secret-project-bound-01234567890123';
const SECRET_BOTH = 'secret-agent-project-bound-0123456789';

function seed(ctx: TestDatabaseContext): void {
  const insert = ctx.db.prepare(`
    INSERT INTO memory_item (id, type, content, importance, privacy_scope, owner_id, project_id, created_at, is_deleted, deleted_at)
    VALUES (?, 'semantic', ?, 0.8, 'private', ?, ?, CURRENT_TIMESTAMP, ?, ?)
  `);
  const expiredAt = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString();
  insert.run('mem-own-live', 'own live memory', 'agent-a', null, 0, null);
  insert.run('mem-other-live', 'other live memory', 'agent-b', null, 0, null);
  insert.run('mem-own-expired', 'own expired memory', 'agent-a', null, 1, expiredAt);
  insert.run('mem-other-expired', 'other expired memory', 'agent-b', null, 1, expiredAt);
  insert.run('mem-project-in', 'bound project memory', 'agent-c', 'project-p', 0, null);
  insert.run('mem-project-out', 'other project memory', 'agent-c', 'project-q', 0, null);
}

function rowExists(ctx: TestDatabaseContext, id: string): boolean {
  return ctx.db.prepare('SELECT 1 FROM memory_item WHERE id = ?').get(id) !== undefined;
}

describe('wipe_memory and admin APIs keep the token-bound owner boundary', () => {
  let ctx: TestDatabaseContext | null = null;
  let closeServer: (() => Promise<void>) | null = null;

  async function startServer(): Promise<number> {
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
        { id: 'bound', secret: SECRET_BOUND, scopes: ['tools:invoke', 'admin:destructive'], agent_id: 'agent-a' },
        { id: 'operator', secret: SECRET_OPERATOR, scopes: ['tools:invoke', 'admin:destructive'] },
        { id: 'project', secret: SECRET_PROJECT, scopes: ['tools:invoke', 'admin:destructive'], project_id: 'project-p' },
        { id: 'both', secret: SECRET_BOTH, scopes: ['tools:invoke', 'admin:destructive'], agent_id: 'agent-a', project_id: 'project-p' },
      ]),
    );
    vi.stubEnv('MEMENTO_PROJECT_SCOPE_ENABLED', 'true');
    vi.stubEnv('MEMENTO_WIPE_MEMORY_ENABLED', 'true');
    vi.stubEnv('SEARCH_REJECTION_GATE', 'typesafe');
    vi.resetModules();
    ctx = await setupTestDatabase();
    seed(ctx);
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

  it('bound token: wiping another owner id answers like a missing id and the memory remains', async () => {
    const port = await startServer();

    const other = await request(port, 'POST', '/tools/wipe_memory', SECRET_BOUND, { id: 'mem-other-live' });
    const missing = await request(port, 'POST', '/tools/wipe_memory', SECRET_BOUND, { id: 'mem-does-not-exist' });

    expect(other.statusCode).toBe(missing.statusCode);
    expect(other.body.replaceAll('mem-other-live', '<id>')).toBe(missing.body.replaceAll('mem-does-not-exist', '<id>'));
    expect(rowExists(ctx!, 'mem-other-live')).toBe(true);
  });

  it('bound token: dry run on another owner id returns no candidate', async () => {
    const port = await startServer();

    const response = await request(port, 'POST', '/tools/wipe_memory', SECRET_BOUND, { id: 'mem-other-live', dry_run: true });

    expect(response.body).not.toContain('"mem-other-live"');
    expect(rowExists(ctx!, 'mem-other-live')).toBe(true);
  });

  it('bound token: retention purge reaches only its own expired memories', async () => {
    const port = await startServer();

    const dryRun = await request(port, 'POST', '/tools/wipe_memory', SECRET_BOUND, { retention_purge: true, dry_run: true });
    expect(dryRun.statusCode).toBe(200);
    expect(dryRun.body).toContain('mem-own-expired');
    expect(dryRun.body).not.toContain('mem-other-expired');

    ctx!.db.prepare("UPDATE memory_item SET deleted_at = datetime('now') WHERE id IN ('mem-own-expired', 'mem-other-expired')").run();
    const recentKept = await request(port, 'POST', '/tools/wipe_memory', SECRET_BOUND, { retention_purge: true, dry_run: true });
    expect(recentKept.body).not.toContain('mem-own-expired');
    const zeroDays = await request(port, 'POST', '/tools/wipe_memory', SECRET_BOUND, { retention_purge: true, retention_days: 0, dry_run: true });
    expect(zeroDays.body).toContain('mem-own-expired');
    expect(zeroDays.body).not.toContain('mem-other-expired');

    const purge = await request(port, 'POST', '/tools/wipe_memory', SECRET_BOUND, { retention_purge: true, retention_days: 0 });
    expect(purge.statusCode).toBe(200);
    expect(rowExists(ctx!, 'mem-own-expired')).toBe(false);
    expect(rowExists(ctx!, 'mem-other-expired')).toBe(true);
  });

  it('bound token: wiping its own id still works', async () => {
    const port = await startServer();

    const response = await request(port, 'POST', '/tools/wipe_memory', SECRET_BOUND, { id: 'mem-own-live' });

    expect(response.statusCode).toBe(200);
    expect(rowExists(ctx!, 'mem-own-live')).toBe(false);
  });

  it('unbound operator token: wipe and retention purge keep reaching every owner', async () => {
    const port = await startServer();

    const byId = await request(port, 'POST', '/tools/wipe_memory', SECRET_OPERATOR, { id: 'mem-other-live' });
    expect(byId.statusCode).toBe(200);
    expect(rowExists(ctx!, 'mem-other-live')).toBe(false);

    const purge = await request(port, 'POST', '/tools/wipe_memory', SECRET_OPERATOR, { retention_purge: true });
    expect(purge.statusCode).toBe(200);
    expect(rowExists(ctx!, 'mem-own-expired')).toBe(false);
    expect(rowExists(ctx!, 'mem-other-expired')).toBe(false);
  });

  it('bound token: operator admin APIs refuse it, the unbound operator token passes', async () => {
    const port = await startServer();

    for (const path of ['/api/v1/audit/entries', '/api/v1/quality/thresholds']) {
      const bound = await request(port, 'GET', path, SECRET_BOUND);
      expect(bound.statusCode, path).toBe(403);
      const operator = await request(port, 'GET', path, SECRET_OPERATOR);
      expect(operator.statusCode, path).toBe(200);
    }

    const reindex = await request(port, 'POST', '/api/v1/maintenance/reindex', SECRET_BOUND, { provider: 'tfidf', dryRun: true });
    expect(reindex.statusCode).toBe(403);
  });

  it('project-bound token: admin APIs refuse it and another project id answers like a missing id', async () => {
    const port = await startServer();

    const audit = await request(port, 'GET', '/api/v1/audit/entries', SECRET_PROJECT);
    expect(audit.statusCode).toBe(403);

    const other = await request(port, 'POST', '/tools/wipe_memory', SECRET_PROJECT, { id: 'mem-project-out' });
    const missing = await request(port, 'POST', '/tools/wipe_memory', SECRET_PROJECT, { id: 'mem-does-not-exist' });
    expect(other.statusCode).toBe(missing.statusCode);
    expect(other.body.replaceAll('mem-project-out', '<id>')).toBe(missing.body.replaceAll('mem-does-not-exist', '<id>'));
    expect(rowExists(ctx!, 'mem-project-out')).toBe(true);

    const own = await request(port, 'POST', '/tools/wipe_memory', SECRET_PROJECT, { id: 'mem-project-in' });
    expect(own.statusCode).toBe(200);
    expect(rowExists(ctx!, 'mem-project-in')).toBe(false);
  });

  it('rejection gate rebaseline: operator-only, appends a row at the effective threshold', async () => {
    const port = await startServer();
    const path = '/api/v1/maintenance/rejection-gate-baseline';
    const count = () => (ctx!.db.prepare('SELECT COUNT(*) AS n FROM rejection_gate_baseline').get() as { n: number }).n;
    const before = count();

    for (const secret of [SECRET_BOUND, SECRET_PROJECT, SECRET_BOTH]) {
      expect((await request(port, 'POST', path, secret)).statusCode).toBe(403);
    }
    expect(count()).toBe(before);

    const operator = await request(port, 'POST', path, SECRET_OPERATOR);
    expect(operator.statusCode).toBe(201);
    expect(count()).toBe(before + 1);
    const { mementoConfig } = await import('@memento/core');
    const { baseline } = JSON.parse(operator.body);
    expect(baseline.threshold).toBe(mementoConfig.searchRejectionGateThreshold);
    expect(baseline.reference).toBeNull();

    const savedGate = mementoConfig.searchRejectionGate;
    mementoConfig.searchRejectionGate = 'off';
    try {
      expect((await request(port, 'POST', path, SECRET_OPERATOR)).statusCode).toBe(409);
      expect(count()).toBe(before + 1);
    } finally {
      mementoConfig.searchRejectionGate = savedGate;
    }
  });
});
