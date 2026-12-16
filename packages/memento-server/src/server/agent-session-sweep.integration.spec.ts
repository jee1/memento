import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  cleanupTestDatabase,
  setupTestDatabase,
  type TestDatabaseContext,
} from './test/helpers/test-database.js';

const SCOPES = ['tools:invoke'];
const SECRET_AGENT = 'secret-a-0123456789012345678901234';
const SECRET_PROJECT = 'secret-p-0123456789012345678901234';
const SECRET_AGENT_PROJECT = 'secret-c-0123456789012345678901234';
const SECRET_UNBOUND = 'secret-u-0123456789012345678901234';

const CALLERS = [
  { label: 'agent', token: SECRET_AGENT, project: undefined },
  { label: 'project', token: SECRET_PROJECT, project: 'proj-a' },
  { label: 'agent+project', token: SECRET_AGENT_PROJECT, project: 'proj-c' },
] as const;

const EXPIRED = 'ses-expired-b';
const TWO_DAYS_AGO = () => new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();

function request(
  port: number,
  method: string,
  path: string,
  token: string,
  body?: Record<string, unknown>,
): Promise<{ statusCode: number; body: string }> {
  const payload = body === undefined ? '' : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: `/api/v1/agent${path}`,
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          Connection: 'close',
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({ statusCode: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

function agentEvent(type: string, session: string, seq: number, scope: Record<string, unknown>) {
  return {
    contract_version: 1,
    event_id: `evt-${session}-${seq}`,
    event_type: type,
    occurred_at: new Date().toISOString(),
    adapter_name: 'codex',
    adapter_version: '1.0.0',
    session_id: session,
    sequence_no: seq,
    scope,
    payload: {
      SESSION_START: { client_version: '1.0.0', initial_context: 'sweep probe' },
      USER_PROMPT: { content: 'sweep probe', content_format: 'text' },
      PRE_COMPACT: { context_summary: 'sweep probe', token_budget: 4096 },
      STOP: { outcome: 'completed', summary: 'Done' },
    }[type],
  };
}

/** Another owner's session that went quiet two days ago, with one observation a summary can use. */
function seedExpiredSession(db: TestDatabaseContext['db'], id = EXPIRED): void {
  const at = TWO_DAYS_AGO();
  db.prepare(`
    INSERT INTO agent_session (id, adapter_name, adapter_version, contract_version, owner_id, project_id, status, started_at, last_event_at)
    VALUES (?, 'codex', '1.0.0', 1, 'agent-b', 'proj-b', 'ACTIVE', ?, ?)
  `).run(id, at, at);
  db.prepare(`
    INSERT INTO agent_observation (id, adapter_name, event_id, session_id, event_type, sequence_no, payload_json, payload_sha256, status, occurred_at, received_at)
    VALUES (?, 'codex', ?, ?, 'USER_PROMPT', 1, '{"content":"other owner work"}', ?, 'ACCEPTED', ?, ?)
  `).run(`obs-${id}`, `evt-${id}`, id, 'a'.repeat(64), at, at);
}

function expiredSessionTrace(db: TestDatabaseContext['db']) {
  return {
    status: (db.prepare('SELECT status FROM agent_session WHERE id = ?').get(EXPIRED) as { status: string }).status,
    memories: db.prepare('SELECT owner_id, project_id FROM memory_item WHERE session_id = ?').all(EXPIRED),
    telemetry: (db.prepare(`SELECT COUNT(*) AS n FROM telemetry_events WHERE json_extract(extra_data, '$.session_id') = ?`).get(EXPIRED) as { n: number }).n,
  };
}

describe('expired agent session sweep', () => {
  let ctx: TestDatabaseContext | null = null;
  let closeServer: (() => Promise<void>) | null = null;
  let stopScheduler: (() => Promise<void>) | null = null;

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

  beforeEach(async () => {
    vi.stubEnv('ADMIN_API_KEY', '');
    vi.stubEnv(
      'MEMENTO_API_TOKENS',
      JSON.stringify([
        { id: 'a', secret: SECRET_AGENT, scopes: SCOPES, agent_id: 'agent-a' },
        { id: 'p', secret: SECRET_PROJECT, scopes: SCOPES, project_id: 'proj-a' },
        { id: 'c', secret: SECRET_AGENT_PROJECT, scopes: SCOPES, agent_id: 'agent-c', project_id: 'proj-c' },
        { id: 'u', secret: SECRET_UNBOUND, scopes: SCOPES },
      ]),
    );
    vi.resetModules();
    ctx = await setupTestDatabase();
    await ctx.services.batchScheduler?.stop();
    seedExpiredSession(ctx.db);
  });

  afterEach(async () => {
    await stopScheduler?.();
    stopScheduler = null;
    if (closeServer) {
      await closeServer();
      closeServer = null;
    }
    await cleanupTestDatabase(ctx);
    ctx = null;
    vi.unstubAllEnvs();
  });

  it('changes only the caller\'s own session on lifecycle requests', async () => {
    const port = await startRealHttpServer();
    const before = expiredSessionTrace(ctx!.db);
    expect(before).toEqual({ status: 'ACTIVE', memories: [], telemetry: 0 });

    for (const caller of CALLERS) {
      const session = `ses-own-${caller.label.replace('+', '-')}`;
      const scope = caller.project ? { project_id: caller.project } : {};
      const calls: Array<[string, string, Record<string, unknown>]> = [
        ['POST /sessions', '/sessions', agentEvent('SESSION_START', session, 0, scope)],
        ['POST ingest', '/observations:ingest', { events: [agentEvent('USER_PROMPT', session, 1, scope)] }],
        ['POST pre-compact', `/sessions/${session}:pre-compact`, agentEvent('PRE_COMPACT', session, 2, scope)],
        ['POST stop', `/sessions/${session}:stop`, agentEvent('STOP', session, 3, scope)],
      ];
      for (const [name, path, body] of calls) {
        const response = await request(port, 'POST', path, caller.token, body);
        expect(response.statusCode, `${caller.label} ${name}: ${response.body.slice(0, 200)}`).toBeLessThan(300);
        expect(expiredSessionTrace(ctx!.db), `${caller.label} ${name}`).toEqual(before);
      }
    }
  }, 60_000);

  it.each([
    ['batch jobs on', true],
    ['batch jobs off', false],
  ])('sweeps expired sessions on the scheduler with %s and summarizes them for their owner', async (_label, registerBatchJobs) => {
    const { getBatchScheduler } = await import('@memento/core');
    const scheduler = getBatchScheduler();
    await scheduler.start(ctx!.db, undefined, registerBatchJobs);
    stopScheduler = () => scheduler.stop();

    await startRealHttpServer();

    await vi.waitFor(() => expect(expiredSessionTrace(ctx!.db).status).toBe('ABANDONED'), { timeout: 15_000, interval: 100 });
    await vi.waitFor(
      () => expect(expiredSessionTrace(ctx!.db).memories).toEqual([{ owner_id: 'agent-b', project_id: 'proj-b' }]),
      { timeout: 15_000, interval: 100 },
    );
    expect(scheduler.isManualRunnable('agent_session_sweep')).toBe(true);
  }, 60_000);

  it('sweeps more expired sessions than one batch while other requests keep being answered', async () => {
    const total = 200;
    ctx!.db.transaction(() => {
      for (let i = 0; i < total; i++) seedExpiredSession(ctx!.db, `ses-many-${i}`);
    })();
    const active = () => (ctx!.db.prepare(`SELECT COUNT(*) AS n FROM agent_session WHERE id LIKE 'ses-many-%' AND status = 'ACTIVE'`).get() as { n: number }).n;
    const { getBatchScheduler } = await import('@memento/core');
    const scheduler = getBatchScheduler();
    await scheduler.start(ctx!.db, undefined, false);
    stopScheduler = () => scheduler.stop();
    const port = await startRealHttpServer();

    // 정리가 도는 동안 받은 답의 시점에 남은 세션 수를 적는다
    const answeredWhileSweeping: number[] = [];
    const deadline = Date.now() + 30_000;
    while (active() > 0 && Date.now() < deadline) {
      const health = await new Promise<number>((resolve, reject) => {
        http.get({ hostname: '127.0.0.1', port, path: '/health' }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode ?? 0)); }).on('error', reject);
      });
      expect(health).toBe(200);
      const left = active();
      if (left > 0 && left < total) answeredWhileSweeping.push(left);
    }
    expect(active()).toBe(0);
    expect(answeredWhileSweeping.length).toBeGreaterThan(0);
    const summarized = ctx!.db.prepare(`SELECT COUNT(DISTINCT session_id) AS n FROM memory_item WHERE session_id LIKE 'ses-many-%'`).get() as { n: number };
    expect(summarized.n).toBe(total);
  }, 60_000);

  it('lists only the current session\'s injection and provenance records', async () => {
    const port = await startRealHttpServer();
    const session = 'ses-reused';
    const start = (token: string, seq: number, scope: Record<string, unknown>) =>
      request(port, 'POST', '/sessions', token, agentEvent('SESSION_START', session, seq, scope));

    const first = await start(SECRET_AGENT, 0, {});
    expect(first.statusCode, first.body).toBeLessThan(300);
    ctx!.db.prepare(`INSERT INTO memory_item (id, type, content, importance, privacy_scope, owner_id, created_at, is_deleted) VALUES ('mem-reused-a', 'episodic', 'reused probe', 0.5, 'private', 'agent-a', CURRENT_TIMESTAMP, 0)`).run();
    ctx!.db.prepare(`INSERT INTO memory_provenance (id, memory_id, session_id, derivation_type) VALUES ('prov-reused-a', 'mem-reused-a', ?, 'summary')`).run(session);
    const usage = await request(port, 'POST', `/sessions/${session}/injections/inj_reused_a/usage`, SECRET_AGENT, { used_memory_ids: ['mem-reused-a'] });
    expect(usage.statusCode, usage.body).toBe(202);
    const injectionsBefore = JSON.parse((await request(port, 'GET', `/sessions/${session}/injections`, SECRET_AGENT)).body) as { injections: unknown[] };
    expect(injectionsBefore.injections.length).toBeGreaterThan(0);

    expect((await request(port, 'DELETE', `/sessions/${session}`, SECRET_AGENT)).statusCode).toBe(204);

    for (const [token, scope] of [[SECRET_AGENT_PROJECT, { project_id: 'proj-c' }], [SECRET_UNBOUND, { owner_id: 'agent-z' }]] as const) {
      const again = await start(token, 10, scope);
      expect(again.statusCode, again.body).toBeLessThan(300);
      const injections = JSON.parse((await request(port, 'GET', `/sessions/${session}/injections`, token)).body) as { injections: Array<{ injection_id: string }> };
      expect(injections.injections.map((item) => item.injection_id)).not.toContain('inj_reused_a');
      const exported = JSON.parse((await request(port, 'GET', `/sessions/${session}/export`, token)).body) as { provenance: Array<{ id: string }> };
      expect(exported.provenance).toEqual([]);
      expect((await request(port, 'DELETE', `/sessions/${session}`, token)).statusCode).toBe(204);
    }
    expect(ctx!.db.prepare('SELECT source_deleted FROM memory_provenance WHERE id = ?').get('prov-reused-a')).toEqual({ source_deleted: 1 });
  }, 60_000);

  it('lists injection records written since the session started', async () => {
    const port = await startRealHttpServer();
    const session = 'ses-left-behind';
    ctx!.db.prepare(`
      INSERT INTO telemetry_events (id, event_type, request_id, owner_id, outcome, extra_data, created_at)
      VALUES ('tel-left-behind', 'agent.injection.completed', 'agent-injection:inj_left', 'agent-b', 'success', ?, ?)
    `).run(JSON.stringify({ injection_id: 'inj_left', session_id: session, selected: [{ memory_id: 'mem-left' }] }), TWO_DAYS_AGO());

    expect((await request(port, 'POST', '/sessions', SECRET_UNBOUND, agentEvent('SESSION_START', session, 0, {}))).statusCode).toBeLessThan(300);
    const injections = JSON.parse((await request(port, 'GET', `/sessions/${session}/injections`, SECRET_UNBOUND)).body) as { injections: Array<{ injection_id: string }> };
    expect(injections.injections.map((item) => item.injection_id)).not.toContain('inj_left');
  }, 60_000);
});
