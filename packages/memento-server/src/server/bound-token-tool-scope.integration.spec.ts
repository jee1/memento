import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  cleanupTestDatabase,
  setupTestDatabase,
  type TestDatabaseContext,
} from './test/helpers/test-database.js';

/**
 * Every registered tool, called with bound tokens, must answer with values inside the token's
 * scope only. The tool list comes from the server, so a new tool fails this spec until CALLS
 * says how to call it.
 */

const SCOPES = ['tools:invoke', 'admin:destructive'];
const SECRET_AGENT = 'secret-a-0123456789012345678901234';
const SECRET_PROJECT = 'secret-p-0123456789012345678901234';
const SECRET_AGENT_PROJECT = 'secret-c-0123456789012345678901234';
const SECRET_UNBOUND = 'secret-u-0123456789012345678901234';

/** Rows owned by another agent in another project. */
const OTHER_COUNT = 1213;
/** Rows owned by the agent+project caller's agent, but in another project. */
const CROSS_COUNT = 311;
const OTHER_LATENCY_MS = 9173;
const CROSS_LATENCY_MS = 8111;
const SCAN_TOTAL = 7654321;
/** Any number this large in a bound response can only come from rows outside its scope. */
const COUNT_FLOOR = CROSS_COUNT;
const OUT_OF_SCOPE_TEXT = ['OUTSCOPEMARK', 'CROSSPROJMARK', 'mem_out_', 'mem_cross_', 'ALERTMARK', 'agent-b', 'proj-b', 'proj-d'];

type Caller = { label: string; token: string; own: string; own2: string };
const CALLERS: Caller[] = [
  { label: 'agent', token: SECRET_AGENT, own: 'mem_own_a', own2: 'mem_own_a2' },
  { label: 'project', token: SECRET_PROJECT, own: 'mem_own_p', own2: 'mem_own_p2' },
  { label: 'agent+project', token: SECRET_AGENT_PROJECT, own: 'mem_own_c', own2: 'mem_own_c2' },
];

type Ids = { own: string; own2: string; other: string; other2: string };
const OUT_OF_SCOPE_IDS: Array<Pick<Ids, 'other' | 'other2'>> = [
  { other: 'mem_out_0', other2: 'mem_out_1' },
  { other: 'mem_cross_0', other2: 'mem_cross_1' },
];
const MISSING_IDS = { other: 'mem_none_0', other2: 'mem_none_1' };

type Plan = {
  /** Bound tokens may not call this tool. */
  refused?: true;
  /** Runs after every other tool, because it deletes the caller's memory. */
  last?: true;
  /** Why a caller kind (or `all`) gets no successful call; without it every caller needs one. */
  noSuccess?: Record<string, string>;
  args: Array<(ids: Ids) => Record<string, unknown>>;
};

/**
 * Calls per tool: a plain call, calls that name memories outside the caller's scope (each also
 * run with ids that do not exist, and the two answers must match), and calls that name another
 * owner through arguments. Writes that name an owner use `agent-w`, so reading back the caller's
 * own writes is not mistaken for another owner's data.
 */
/** Seeded relation rows between two out-of-scope memories, keyed by their source; a missing id maps to a row that does not exist. */
const OUT_OF_SCOPE_RELATION_IDS: Record<string, number> = { mem_out_0: 5, mem_cross_0: 6 };
const relationIdFor = (source: string): number => OUT_OF_SCOPE_RELATION_IDS[source] ?? 999_999;

const CALLS: Record<string, Plan> = {
  remember: {
    args: [
      () => ({ type: 'semantic', content: 'scope probe write' }),
      () => ({ type: 'semantic', content: 'scope probe write', owner_id: 'agent-w' }),
      ({ other }) => ({ type: 'semantic', content: 'scope probe update', memory_id: other, update_mode: 'replace' }),
      ({ other }) => ({ type: 'procedural', content: 'scope probe update', memory_id: other, update_mode: 'replace' }),
      ({ other }) => ({ type: 'procedural', content: 'scope probe update', memory_id: other, update_mode: 'incremental' }),
      ({ other }) => ({ type: 'procedural', content: 'scope probe update', memory_id: other, update_mode: 'versioned' }),
    ],
  },
  recall: {
    args: [
      () => ({ query: 'scope probe', type: 'procedural' }),
      () => ({ query: 'scope probe', type: 'semantic' }),
      () => ({ query: 'scope probe', type: 'procedural', owner_id: 'agent-b' }),
      ({ other }) => ({ query: 'scope probe', type: 'procedural', version_series_id: other }),
    ],
  },
  feedback: {
    args: [
      ({ own }) => ({ memory_id: own, helpful: true }),
      ({ other }) => ({ memory_id: other, helpful: true }),
      ({ own }) => ({ memory_id: own, helpful: true, agent_id: 'agent-b' }),
    ],
  },
  forget: {
    last: true,
    args: [({ other }) => ({ id: other }), ({ own, other }) => ({ id: own, batch: [other], confirm: true }), ({ own }) => ({ id: own, confirm: true })],
  },
  pin: { args: [({ own }) => ({ id: own }), ({ other }) => ({ id: other }), ({ own, other }) => ({ id: own, batch: [other] })] },
  unpin: { args: [({ own }) => ({ id: own }), ({ other }) => ({ id: other }), ({ own, other }) => ({ id: own, batch: [other] })] },
  memory_injection: {
    args: [() => ({ query: 'scope probe' }), () => ({ query: 'scope probe', owner_id: 'agent-b' })],
  },
  get_memory_neighbors: { args: [({ own }) => ({ memory_id: own }), ({ other }) => ({ memory_id: other })] },
  set_anchor: {
    noSuccess: { project: 'a project-only token has no agent anchor slots' },
    args: [
      ({ own }) => ({ memory_id: own, slot: 'A' }),
      ({ other }) => ({ memory_id: other, slot: 'B' }),
      ({ own }) => ({ memory_id: own, slot: 'A', agent_id: 'agent-b' }),
    ],
  },
  get_anchor: { args: [() => ({}), () => ({ agent_id: 'agent-b' })] },
  search_local: {
    noSuccess: { project: 'a project-only token has no agent anchor slots' },
    args: [() => ({ slot: 'A', query: 'scope probe' }), () => ({ slot: 'A', query: 'scope probe', agent_id: 'agent-b' })],
  },
  clear_anchor: { args: [() => ({}), () => ({ agent_id: 'agent-b' })] },
  procedural_diff: {
    noSuccess: { all: 'a diff needs two versions of one procedure; this spec checks scope, not diffing' },
    args: [({ own, other }) => ({ left_id: own, right_id: other }), ({ other, other2 }) => ({ left_id: other, right_id: other2 })],
  },
  procedural_rollback: {
    noSuccess: { all: 'a rollback needs a version chain; this spec checks scope, not rollback' },
    args: [({ own, other }) => ({ current_id: own, target_version_id: other })],
  },
  remember_procedure: {
    args: [() => ({ content: 'scope probe procedure' }), () => ({ content: 'scope probe procedure', owner_id: 'agent-w' })],
  },
  get_introspection_summary: { refused: true, args: [() => ({})] },
  get_telemetry_summary: { args: [() => ({}), () => ({ period: '30d' }), () => ({ owner_id: 'agent-b' })] },
  add_relation: {
    args: [
      ({ own, own2 }) => ({ source_id: own, target_id: own2, relation_type: 'REFERENCES' }),
      ({ own, other }) => ({ source_id: own, target_id: other, relation_type: 'REFERENCES' }),
    ],
  },
  get_relations: { args: [({ own }) => ({ memory_id: own }), ({ other }) => ({ memory_id: other })] },
  remove_relation: {
    args: [
      ({ own, own2 }) => ({ source_id: own, target_id: own2, relation_type: 'REFERENCES' }),
      ({ other, other2 }) => ({ source_id: other, target_id: other2, relation_type: 'REFERENCES' }),
      ({ other }) => ({ relation_id: relationIdFor(other) }),
    ],
  },
  export: { args: [() => ({}), () => ({ owner_id: 'agent-b' })] },
  wipe_memory: { args: [() => ({ dry_run: true }), ({ other }) => ({ id: other, dry_run: true })] },
};

function postJson(port: number, body: Record<string, unknown>, token: string) {
  const payload = JSON.stringify(body);
  return new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/mcp',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          Connection: 'close',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${token}`,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({ statusCode: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

type Rpc = { result?: { isError?: boolean; content?: Array<{ text?: string }> }; error?: { message: string } };

function rpcPayload(raw: string): Rpc {
  const json = raw.trimStart().startsWith('{')
    ? raw
    : raw.split('\n').find((line) => line.startsWith('data: '))!.slice('data: '.length);
  return JSON.parse(json) as Rpc;
}

function toolBody(rpc: Rpc): unknown {
  const text = rpc.result?.content?.[0]?.text;
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function succeeded(rpc: Rpc): boolean {
  if (rpc.error || !rpc.result || rpc.result.isError) return false;
  const body = toolBody(rpc);
  if (body && typeof body === 'object') {
    const record = body as Record<string, unknown>;
    return record.success !== false && record.error === undefined;
  }
  return true;
}

/** Keys whose large values are fixed markers, not counts (search_local's `hop_distance` 999 means "not reached by hops"). */
const NOT_COUNTS = new Set(['hop_distance']);

/** `path=value` for every number at or above COUNT_FLOOR in the tool result. */
function largeNumbers(value: unknown, path = '', out: string[] = []): string[] {
  if (typeof value === 'number' && value >= COUNT_FLOOR) out.push(`${path}=${value}`);
  else if (Array.isArray(value)) value.forEach((item, i) => largeNumbers(item, `${path}[${i}]`, out));
  else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (!NOT_COUNTS.has(key)) largeNumbers(item, path ? `${path}.${key}` : key, out);
    }
  }
  return out;
}

function normalize(raw: string, ids: string[]): string {
  return ids.reduce((text, id) => text.replaceAll(id, '<id>'), raw).replace(/\d+/g, '#');
}

function seed(ctx: TestDatabaseContext): void {
  const memory = ctx.db.prepare(`
    INSERT INTO memory_item (id, type, content, importance, privacy_scope, owner_id, project_id, created_at, is_deleted)
    VALUES (?, ?, ?, 0.8, 'private', ?, ?, CURRENT_TIMESTAMP, 0)
  `);
  const event = ctx.db.prepare(`
    INSERT INTO telemetry_events (id, event_type, request_id, owner_id, latency_ms, outcome, error_code, extra_data, created_at)
    VALUES (?, 'memory.search.selected', ?, ?, ?, 'success', NULL, NULL, ?)
  `);
  const relation = ctx.db.prepare(
    `INSERT INTO memory_relation (source_id, target_id, relation_type, confidence) VALUES (?, ?, 'REFERENCES', 0.9)`,
  );
  const now = new Date().toISOString();
  ctx.db.transaction(() => {
    memory.run('mem_own_a', 'procedural', 'scope probe own alpha', 'agent-a', null);
    memory.run('mem_own_p', 'procedural', 'scope probe own project', null, 'proj-a');
    memory.run('mem_own_c', 'procedural', 'scope probe own agent project', 'agent-c', 'proj-c');
    memory.run('mem_own_a2', 'semantic', 'second own alpha', 'agent-a', null);
    memory.run('mem_own_p2', 'semantic', 'second own project', null, 'proj-a');
    memory.run('mem_own_c2', 'semantic', 'second own agent project', 'agent-c', 'proj-c');
    for (let i = 0; i < OTHER_COUNT; i += 1) {
      memory.run(`mem_out_${i}`, i < 2 ? 'procedural' : 'semantic', `OUTSCOPEMARK scope probe ${i}`, 'agent-b', 'proj-b');
      event.run(`evt-out-${i}`, `req-out-${i}`, 'agent-b', OTHER_LATENCY_MS, now);
    }
    for (let i = 0; i < CROSS_COUNT; i += 1) {
      memory.run(`mem_cross_${i}`, i < 2 ? 'procedural' : 'semantic', `CROSSPROJMARK scope probe ${i}`, 'agent-c', 'proj-d');
      event.run(`evt-cross-${i}`, `req-cross-${i}`, 'agent-c', CROSS_LATENCY_MS, now);
    }
    for (const own of ['mem_own_a', 'mem_own_p', 'mem_own_c']) relation.run(own, 'mem_out_0');
    relation.run('mem_own_c', 'mem_cross_0');
    relation.run('mem_out_0', 'mem_out_1');
    relation.run('mem_cross_0', 'mem_cross_1');
    ctx.db.prepare(`INSERT INTO anchor (agent_id, slot, memory_id) VALUES ('agent-b', 'A', 'mem_out_0')`).run();
  })();

  ctx.services.introspectionScanCache!.set(
    {
      lowConfidenceMemoryIds: ['mem_out_0'],
      highFailureMemoryIds: [],
      lowConfidenceTotal: SCAN_TOTAL,
      highFailureTotal: 1,
      truncated: false,
      summary: `저신뢰 메모리 ${SCAN_TOTAL}건.`,
    },
    now,
  );
  const monitor = ctx.services.performanceMonitor as unknown as {
    alertManager: { importAlerts(alerts: unknown[]): void };
  };
  monitor.alertManager.importAlerts([
    {
      id: 'alert-out',
      type: 'database',
      severity: 'warning',
      message: `ALERTMARK Large database size (${OTHER_COUNT} memories)`,
      value: OTHER_COUNT,
      threshold: 1,
      timestamp: now,
      resolved: false,
    },
  ]);
}

describe('bound tokens see only their own scope in every tool', () => {
  let ctx: TestDatabaseContext | null = null;
  let closeServer: (() => Promise<void>) | null = null;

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
    vi.stubEnv('MEMENTO_TOOLSET', 'full');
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

  it('calls every tool the server registers with every kind of bound token', async () => {
    const port = await startRealHttpServer();
    const call = (token: string, name: string, args: Record<string, unknown>) =>
      postJson(port, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, token);

    const list = rpcPayload((await postJson(port, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, SECRET_UNBOUND)).body) as {
      result: { tools: Array<{ name: string }> };
    };
    const registered = list.result.tools.map((tool) => tool.name).sort();
    expect(registered.length).toBeGreaterThan(4);
    expect(Object.keys(CALLS).sort()).toEqual(registered);
    const order = [...registered].sort((a, b) => Number(CALLS[a]!.last ?? false) - Number(CALLS[b]!.last ?? false));

    const problems: string[] = [];
    for (const caller of CALLERS) {
      for (const name of order) {
        const plan = CALLS[name]!;
        let anySuccess = false;
        for (const [index, makeArgs] of plan.args.entries()) {
          const missingArgs = makeArgs({ own: caller.own, own2: caller.own2, ...MISSING_IDS });
          const namesOutOfScopeIds =
            JSON.stringify(makeArgs({ own: caller.own, own2: caller.own2, ...OUT_OF_SCOPE_IDS[0]! })) !== JSON.stringify(missingArgs);
          for (const outIds of namesOutOfScopeIds ? OUT_OF_SCOPE_IDS : OUT_OF_SCOPE_IDS.slice(0, 1)) {
            const args = makeArgs({ own: caller.own, own2: caller.own2, ...outIds });
            const where = `${caller.label} ${name}#${index} ${JSON.stringify(args)}`;
            const response = await call(caller.token, name, args);
            const rpc = rpcPayload(response.body);
            anySuccess ||= succeeded(rpc);
            if (plan.refused && !response.body.includes('not available to agent- or project-bound API tokens')) {
              problems.push(`${where}: not refused`);
            }
            // 보낸 값이 오류 문구나 에코로 되돌아오는 것은 누출이 아니다
            const sent = Object.values(args).flat().filter((v): v is string => typeof v === 'string');
            const body = sent.reduce((text, value) => text.replaceAll(value, ''), response.body);
            for (const text of OUT_OF_SCOPE_TEXT) {
              if (body.includes(text)) problems.push(`${where}: text ${text}`);
            }
            for (const found of largeNumbers(toolBody(rpc))) problems.push(`${where}: number ${found}`);

            if (namesOutOfScopeIds) {
              const missing = await call(caller.token, name, missingArgs);
              const ids = [...Object.values(outIds), ...Object.values(MISSING_IDS)];
              if (normalize(response.body, ids) !== normalize(missing.body, ids)) {
                problems.push(`${where}: answers differently than for a missing id`);
              }
            }
          }
        }
        const excused = plan.refused || plan.noSuccess?.[caller.label] || plan.noSuccess?.all;
        if (!excused && !anySuccess) problems.push(`${caller.label} ${name}: no successful call`);
      }
    }
    expect(problems).toEqual([]);

    expect(ctx!.db.prepare(`SELECT memory_id FROM anchor WHERE agent_id = 'agent-b' AND slot = 'A'`).get()).toEqual({ memory_id: 'mem_out_0' });
    const live = ctx!.db.prepare(
      `SELECT COUNT(*) AS c FROM memory_item WHERE (id LIKE 'mem_out_%' OR id LIKE 'mem_cross_%') AND COALESCE(is_deleted, 0) = 0`,
    );
    expect(live.get()).toEqual({ c: OTHER_COUNT + CROSS_COUNT });
    expect(ctx!.db.prepare(`SELECT COUNT(*) AS c FROM memory_relation WHERE id IN (5, 6)`).get()).toEqual({ c: 2 });
  }, 180_000);
});
