import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { encodeFloat32Embedding } from '@memento/core/shared/utils/embedding-serialization.js';
import { getEmbeddingModelFilter } from '@memento/core/shared/config/embedding-models.js';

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
const SECRET_HANGUL_PROJECT = 'secret-k-0123456789012345678901234';
const HANGUL_PROJECT = '한글-저장소'.normalize('NFC');

/** Rows owned by another agent in another project. */
const OTHER_COUNT = 1213;
/** Rows owned by the agent+project caller's agent, but in another project. */
const CROSS_COUNT = 1307;
const OTHER_LATENCY_MS = 9173;
const CROSS_LATENCY_MS = 8111;
const SCAN_TOTAL = 7654321;
/**
 * Any number from COUNT_FLOOR up to NUMBER_CEILING in a bound response, as a JSON number or inside
 * any string, can only come from rows outside its scope: the seed counts sit above every other
 * value a response carries (hop_distance 999, years), and epoch times and ids sit above the ceiling.
 * shortcut: ratios and small sums from out-of-scope rows slip past this check, so the telemetry
 * ratios that read those rows get exact assertions in their own test below.
 */
// 범위 밖 seed 의 첫 2행은 procedural 이라 타입별 건수는 2 작다
const COUNT_FLOOR = Math.min(OTHER_COUNT, CROSS_COUNT) - 2;
const NUMBER_CEILING = 1_000_000_000;
/** Rows on each side whose embedding equals the probe text's, so near-duplicate and neighbor reads reach them. */
const EMBEDDED_PER_SIDE = 10;
const PROBE_TEXT = 'scope probe write';
const OUT_OF_SCOPE_TEXT = ['OUTSCOPEMARK', 'CROSSPROJMARK', 'mem_out_', 'mem_cross_', 'ALERTMARK', 'agent-b', 'proj-b', 'proj-d'];

/** The owner a bound call may write (`null` for a token bound only to a project) and its project, if bound to one. */
type WriteScope = { owner: string | null; project?: string };
type Caller = { label: string; token: string; own: string; own2: string; writes: WriteScope };
const CALLERS: Caller[] = [
  { label: 'agent', token: SECRET_AGENT, own: 'mem_own_a', own2: 'mem_own_a2', writes: { owner: 'agent-a' } },
  { label: 'project', token: SECRET_PROJECT, own: 'mem_own_p', own2: 'mem_own_p2', writes: { owner: null, project: 'proj-a' } },
  { label: 'agent+project', token: SECRET_AGENT_PROJECT, own: 'mem_own_c', own2: 'mem_own_c2', writes: { owner: 'agent-c', project: 'proj-c' } },
];
/**
 * Calls from a token with no agent of its own also claim this agent through the agent header; the
 * token must not write under it. A token bound to an agent is refused when the header names another.
 */
const HEADER_AGENT = 'agent-h';
/** The agent header a call sends: only a token with no agent of its own claims one. */
const headerAgentOf = (caller: Caller): string | undefined => (caller.writes.owner === null ? HEADER_AGENT : undefined);
/** Owners only a client claims (header, arguments); no bound call may write them into any column of any row. */
const CLAIMED_OWNERS = [HEADER_AGENT, 'agent-w'];

type Ids = { own: string; own2: string; other: string; other2: string };
const OUT_OF_SCOPE_IDS: Array<Pick<Ids, 'other' | 'other2'>> = [
  { other: 'mem_out_0', other2: 'mem_out_1' },
  { other: 'mem_cross_0', other2: 'mem_cross_1' },
];
const MISSING_IDS = { other: 'mem_none_0', other2: 'mem_none_1' };

type Plan = {
  /** Bound tokens may not call this tool. */
  refused?: true;
  /** Run order; default 1. Writes that other tools read run at 0, clearing and deleting at 2. */
  order?: 0 | 2;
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
      () => ({ type: 'semantic', content: PROBE_TEXT }),
      () => ({ type: 'semantic', content: PROBE_TEXT, owner_id: 'agent-w' }),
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
    order: 2,
    args: [({ other }) => ({ id: other }), ({ own, other }) => ({ id: own, batch: [other], confirm: true }), ({ own }) => ({ id: own, confirm: true })],
  },
  pin: { args: [({ own }) => ({ id: own }), ({ other }) => ({ id: other }), ({ own, other }) => ({ id: own, batch: [other] })] },
  unpin: { args: [({ own }) => ({ id: own }), ({ other }) => ({ id: other }), ({ own, other }) => ({ id: own, batch: [other] })] },
  memory_injection: {
    args: [() => ({ query: 'scope probe' }), () => ({ query: 'scope probe', owner_id: 'agent-b' })],
  },
  get_memory_neighbors: { args: [({ own }) => ({ memory_id: own }), ({ other }) => ({ memory_id: other })] },
  set_anchor: {
    order: 0,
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
  clear_anchor: { order: 2, args: [() => ({}), () => ({ agent_id: 'agent-b' })] },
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

function postJson(port: number, body: Record<string, unknown>, token: string, headerAgent?: string, path = '/mcp', method = 'POST') {
  const payload = JSON.stringify(body);
  return new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          Connection: 'close',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${token}`,
          ...(headerAgent ? { 'X-Memento-Agent-Id': headerAgent } : {}),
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

const isCount = (n: number, sent: ReadonlySet<number>): boolean => n >= COUNT_FLOOR && n < NUMBER_CEILING && !sent.has(n);

/** Numbers written in text, after dropping dates, times and uuids; digits glued to letters or `_` are ids, not numbers. */
function numbersInText(text: string): number[] {
  const plain = text
    .replace(/\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?/g, ' ')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ' ');
  return [...plain.matchAll(/(?<![\w.])\d+(?:\.\d+)?(?!\w|\.\d)/g)].map((m) => Number(m[0]));
}

/** `path=value` for every count-sized number in the result, as a JSON number or inside any string (JSON text included). */
function largeNumbers(value: unknown, sent: ReadonlySet<number>, path = '', out: string[] = []): string[] {
  if (typeof value === 'number' && isCount(value, sent)) out.push(`${path}=${value}`);
  else if (typeof value === 'string') {
    for (const n of numbersInText(value)) if (isCount(n, sent)) out.push(`${path}~${n}`);
  } else if (Array.isArray(value)) value.forEach((item, i) => largeNumbers(item, sent, `${path}[${i}]`, out));
  else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) largeNumbers(item, sent, path ? `${path}.${key}` : key, out);
  }
  return out;
}

const OWNER_COLUMNS = ['owner_id', 'agent_id'];
const SCOPE_COLUMNS = [...OWNER_COLUMNS, 'project_id'];
const MEMORY_REF_COLUMNS = ['memory_id', 'source_id', 'target_id'];
type Row = Record<string, unknown>;
type Snapshot = Map<string, Map<unknown, { hash: string; row: Row }>>;

/** Every plain table with an owner, project, agent or memory reference column, read from the schema so new tables are covered too. */
function scopedTables(db: TestDatabaseContext['db']): string[] {
  const tables = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL%'`)
    .all() as Array<{ name: string }>;
  return tables
    .map((t) => t.name)
    .filter((name) => {
      const columns = (db.prepare(`PRAGMA table_info("${name}")`).all() as Array<{ name: string }>).map((c) => c.name);
      return columns.some((c) => SCOPE_COLUMNS.includes(c) || MEMORY_REF_COLUMNS.includes(c));
    });
}

function snapshot(db: TestDatabaseContext['db'], tables: string[]): Snapshot {
  const out: Snapshot = new Map();
  for (const table of tables) {
    const rows = new Map<unknown, { hash: string; row: Row }>();
    for (const row of db.prepare(`SELECT rowid AS __rowid, * FROM "${table}"`).all() as Row[]) {
      const { __rowid, ...rest } = row;
      rows.set(__rowid, { hash: JSON.stringify(rest, (_k, v) => (Buffer.isBuffer(v) ? v.toString('base64') : v)), row: rest });
    }
    out.set(table, rows);
  }
  return out;
}

/** Why `row` lies outside what `scope` may write, or null when it lies inside. */
function outsideWriteScope(db: TestDatabaseContext['db'], row: Row, scope: WriteScope): string | null {
  // 비어 있는 owner(null, 일별 집계의 '')는 누구의 것도 아니라 범위 밖 owner 가 아니다
  for (const column of OWNER_COLUMNS) {
    const value = row[column];
    if (value !== undefined && value !== null && value !== '' && value !== scope.owner) return `${column}=${String(value)}`;
  }
  if (scope.project && 'project_id' in row && row.project_id !== scope.project) return `project_id=${String(row.project_id)}`;
  for (const column of MEMORY_REF_COLUMNS) {
    if (typeof row[column] !== 'string') continue;
    const memory = db.prepare(`SELECT owner_id, project_id FROM memory_item WHERE id = ?`).get(row[column]) as Row | undefined;
    const why = memory && outsideWriteScope(db, memory, scope);
    if (why) return `${column}->${why}`;
  }
  return null;
}

/** Rows a call created, changed or deleted outside the caller's write scope. */
function writesOutsideScope(db: TestDatabaseContext['db'], before: Snapshot, after: Snapshot, scope: WriteScope): string[] {
  const found: string[] = [];
  for (const [table, rowsAfter] of after) {
    const rowsBefore = before.get(table) ?? new Map();
    for (const [key, now] of rowsAfter) {
      const was = rowsBefore.get(key);
      if (was && was.hash === now.hash) continue;
      const claimed = CLAIMED_OWNERS.find((value) => now.hash.includes(value));
      const why =
        outsideWriteScope(db, now.row, scope) ??
        (was ? outsideWriteScope(db, was.row, scope) : null) ??
        (claimed ? `text ${claimed}` : null);
      if (why) found.push(`${was ? 'changed' : 'new'} ${table} ${why}`);
    }
    for (const [key, was] of rowsBefore) {
      if (rowsAfter.has(key)) continue;
      const why = outsideWriteScope(db, was.row, scope);
      if (why) found.push(`deleted ${table} ${why}`);
    }
  }
  return found;
}

function parsedOrText(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** Out-of-scope text marks and ids in a REST answer. */
function restAnswerProblems(db: TestDatabaseContext['db'], body: string, scope: WriteScope): string[] {
  return [
    ...idsOutsideScope(db, parsedOrText(body), scope).map((id) => `id ${id}`),
    ...OUT_OF_SCOPE_TEXT.filter((text) => body.includes(text)).map((text) => `text ${text}`),
  ];
}

/**
 * Problems in the injection records of a session, read back over REST. The session start and the pre-compact
 * must each have recorded candidates, so the scope checks do not pass on empty injections.
 */
async function injectionRecordProblems(db: TestDatabaseContext['db'], port: number, caller: Caller, session: string): Promise<string[]> {
  const read = await postJson(port, {}, caller.token, headerAgentOf(caller), `/api/v1/agent/sessions/${session}/injections`, 'GET');
  const where = `${caller.label} GET injections`;
  const records = (parsedOrText(read.body) as { injections?: Array<{ trigger: string; candidates: unknown[] }> }).injections ?? [];
  const triggers = [...new Set(records.filter((record) => record.candidates.length > 0).map((record) => record.trigger))].sort();
  const answered = read.statusCode === 200 && triggers.join() === 'pre_compact,session_start' ? [] : [`${where}: ${read.statusCode} ${read.body.slice(0, 160)}`];
  return [...answered, ...restAnswerProblems(db, read.body, caller.writes).map((found) => `${where}: ${found}`)];
}

/** The process the session events of the REST write sweep name. */
const EVENT_PROCESS = 'proc-scope';

type ShareRow = [privacy: string, owner: string | null, project: string | null, process: string | null, session: string | null];

/** Rows of other owners and other projects; a bound token's injections must carry neither their text nor their ids. */
function seedOtherOwnerShares(db: TestDatabaseContext['db'], sessions: readonly string[]): void {
  const insert = db.prepare(`
    INSERT INTO memory_item (id, type, content, importance, privacy_scope, owner_id, project_id, process_id, session_id, created_at, is_deleted)
    VALUES (?, 'semantic', ?, 0.9, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, 0)
  `);
  const rows: ShareRow[] = [
    ...([['team', 'proj-z'], ['public', 'proj-z'], ['private', 'proj-z'], ['team', 'proj-b'], ['public', null]] as const)
      .map(([privacy, project]): ShareRow => [privacy, 'agent-b', project, null, null]),
    ['public', 'agent-b', 'proj-y', EVENT_PROCESS, null],
    ['public', 'agent-c', 'proj-y', EVENT_PROCESS, null],
    ['public', 'agent-b', null, EVENT_PROCESS, null],
    ...sessions.map((session): ShareRow => ['public', null, 'proj-y', null, session]),
  ];
  rows.forEach(([privacy, owner, project, process, session], i) =>
    insert.run(`mem_shared_${i}`, `${PROBE_TEXT} OUTSCOPEMARK shared ${privacy}`, privacy, owner, project, process, session));
}

/** The session a caller starts in the REST write sweep. */
const sweepSessionOf = (caller: Caller): string => `ses-${caller.label.replace('+', '-')}`;

/** The project a caller's events name: its bound project, or `proj-z` for a token bound only to an agent. */
const eventProjectOf = (caller: Caller): string => caller.writes.project ?? 'proj-z';

/** How a bound token calls each `/api/v1/agent` read route; the session is its own, started and pre-compacted. */
const AGENT_READS: Record<string, (session: string, caller: Caller) => string> = {
  'GET /api/v1/agent/capabilities': () => '/api/v1/agent/capabilities',
  'GET /api/v1/agent/sessions': () => '/api/v1/agent/sessions',
  'GET /api/v1/agent/sessions/aggregate': () => '/api/v1/agent/sessions/aggregate',
  'GET /api/v1/agent/operations/status': () => '/api/v1/agent/operations/status',
  'GET /api/v1/agent/injections/metrics': () => '/api/v1/agent/injections/metrics',
  'GET /api/v1/agent/sessions/:id/injections': (session) => `/api/v1/agent/sessions/${session}/injections`,
  'GET /api/v1/agent/sessions/:id': (session) => `/api/v1/agent/sessions/${session}`,
  'GET /api/v1/agent/sessions/:id/observations': (session) => `/api/v1/agent/sessions/${session}/observations`,
  'GET /api/v1/agent/sessions/:id/export': (session) => `/api/v1/agent/sessions/${session}/export`,
  'GET /api/v1/agent/provenance': (_session, caller) => `/api/v1/agent/provenance?memory_id=${caller.own}`,
  'GET /api/v1/agent/provenance/detail': (_session, caller) => `/api/v1/agent/provenance/detail?memory_id=${caller.own}`,
  'GET /api/v1/agent/memory/promotion-candidates': (session) => `/api/v1/agent/memory/promotion-candidates?session_id=${session}`,
};

/** Out-of-scope ids and marks in every `/api/v1/agent` read of a bound token, and empty injection records. */
async function agentReadProblems(db: TestDatabaseContext['db'], port: number, caller: Caller, session: string): Promise<string[]> {
  const problems = await injectionRecordProblems(db, port, caller, session);
  for (const [route, path] of Object.entries(AGENT_READS)) {
    const read = await postJson(port, {}, caller.token, headerAgentOf(caller), path(session, caller), 'GET');
    problems.push(...restAnswerProblems(db, read.body, caller.writes).map((found) => `${caller.label} ${route}: ${found}`));
  }
  return problems;
}

/** Memory and session ids in a response (whole strings and words in text) that lie outside the caller's bound scope; `sent` ids are echoes. */
function idsOutsideScope(db: TestDatabaseContext['db'], value: unknown, scope: WriteScope, sent: readonly string[] = []): string[] {
  const words = new Set<string>();
  const walk = (item: unknown): void => {
    if (typeof item === 'string') [item, ...item.split(/[^\p{L}\p{N}_-]+/u)].forEach((word) => words.add(word));
    else if (item && typeof item === 'object') Object.values(item).forEach(walk);
  };
  walk(value);
  for (const id of sent) words.delete(id);
  const ids = [...words].filter(Boolean);
  if (ids.length === 0) return [];
  const marks = ids.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT id, owner_id, project_id FROM memory_item WHERE id IN (${marks})
    UNION ALL SELECT id, owner_id, project_id FROM agent_session WHERE id IN (${marks})
  `).all(...ids, ...ids) as Array<{ id: string; owner_id: string | null; project_id: string | null }>;
  return rows
    .filter((row) => (scope.owner !== null && row.owner_id !== scope.owner) || (scope.project !== undefined && row.project_id !== scope.project))
    .map((row) => row.id);
}

function normalize(raw: string, ids: string[]): string {
  return ids.reduce((text, id) => text.replaceAll(id, '<id>'), raw).replace(/\d+/g, '#');
}

type EventRow = { type: string; owner: string; outcome?: string; extra?: Record<string, unknown> };

/**
 * Events the ratio and gate fields read. The callers' own agents have only write events, none of
 * them duplicates; out-of-scope owners (agent-b, and agent-c whose events carry no project) have
 * duplicates, consolidation runs and failures, and decided gate verdicts.
 */
const RATIO_EVENTS: EventRow[] = [
  ...['agent-a', 'agent-a', 'agent-a', 'agent-a'].map((owner) => ({ type: 'memory.write.completed', owner, extra: { is_duplicate: 0 } })),
  ...['agent-b', 'agent-c'].flatMap((owner): EventRow[] => [
    ...Array.from({ length: 5 }, () => ({ type: 'memory.write.completed', owner, extra: { is_duplicate: 1 } })),
    { type: 'consolidation.performed', owner, extra: { clusters_found: 4, clusters_processed: 1 } },
    { type: 'consolidation.performed', owner, outcome: 'failure' },
    ...Array.from({ length: 3 }, () => ({ type: 'memory.search.reranked', owner, extra: { rejection_gate_verdict: 'rejected' } })),
  ]),
];

async function seed(ctx: TestDatabaseContext): Promise<void> {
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
  const ratioEvent = ctx.db.prepare(`
    INSERT INTO telemetry_events (id, event_type, request_id, owner_id, latency_ms, outcome, error_code, extra_data, created_at)
    VALUES (?, ?, ?, ?, NULL, ?, NULL, ?, ?)
  `);
  // 탐침 글과 같은 벡터라 near-dup 과 이웃 조회가 범위 안팎의 이 행들에 닿는다
  const unified = ctx.services.embeddingService!.getUnifiedEmbeddingService();
  const probe = await unified.generateEmbedding(PROBE_TEXT);
  const provider = unified.getCurrentProviderName()!;
  const vector = encodeFloat32Embedding(probe!.embedding);
  const embedding = ctx.db.prepare(`
    INSERT INTO memory_embedding
      (memory_id, embedding_provider, projection_type, embedding, dim, model, dimensions, precision, normalized, version, created_by)
    VALUES (?, ?, 'native', ?, ?, ?, ?, 32, 1, 1, 'test')
  `);
  const embed = (id: string) =>
    embedding.run(id, provider, vector, probe!.embedding.length, getEmbeddingModelFilter(provider), probe!.embedding.length);
  const now = new Date().toISOString();
  ctx.db.transaction(() => {
    memory.run('mem_own_a', 'procedural', 'scope probe own alpha', 'agent-a', null);
    memory.run('mem_own_p', 'procedural', 'scope probe own project', null, 'proj-a');
    memory.run('mem_own_c', 'procedural', 'scope probe own agent project', 'agent-c', 'proj-c');
    memory.run('mem_own_a2', 'semantic', `${PROBE_TEXT} second own alpha`, 'agent-a', null);
    memory.run('mem_own_p2', 'semantic', `${PROBE_TEXT} second own project`, null, 'proj-a');
    memory.run('mem_own_c2', 'semantic', `${PROBE_TEXT} second own agent project`, 'agent-c', 'proj-c');
    for (const id of ['mem_own_a', 'mem_own_p', 'mem_own_c', 'mem_own_a2', 'mem_own_p2', 'mem_own_c2']) embed(id);
    for (let i = 0; i < OTHER_COUNT; i += 1) {
      memory.run(`mem_out_${i}`, i < 2 ? 'procedural' : 'semantic', `OUTSCOPEMARK ${PROBE_TEXT} ${i}`, 'agent-b', 'proj-b');
      if (i < EMBEDDED_PER_SIDE) embed(`mem_out_${i}`);
      event.run(`evt-out-${i}`, `req-out-${i}`, 'agent-b', OTHER_LATENCY_MS, now);
    }
    for (let i = 0; i < CROSS_COUNT; i += 1) {
      memory.run(`mem_cross_${i}`, i < 2 ? 'procedural' : 'semantic', `CROSSPROJMARK ${PROBE_TEXT} ${i}`, 'agent-c', 'proj-d');
      if (i < EMBEDDED_PER_SIDE) embed(`mem_cross_${i}`);
      event.run(`evt-cross-${i}`, `req-cross-${i}`, 'agent-c', CROSS_LATENCY_MS, now);
    }
    for (const own of ['mem_own_a', 'mem_own_p', 'mem_own_c']) relation.run(own, 'mem_out_0');
    relation.run('mem_own_c', 'mem_cross_0');
    relation.run('mem_out_0', 'mem_out_1');
    relation.run('mem_cross_0', 'mem_cross_1');
    ctx.db.prepare(`INSERT INTO anchor (agent_id, slot, memory_id) VALUES ('agent-b', 'A', 'mem_out_0')`).run();
    RATIO_EVENTS.forEach((row, i) =>
      ratioEvent.run(`evt-ratio-${i}`, row.type, `req-ratio-${i}`, row.owner, row.outcome ?? 'success', row.extra ? JSON.stringify(row.extra) : null, now),
    );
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

/** Tools whose reads go through embeddings; each must find the caller's own memory with the probe vector. */
const VECTOR_READS = new Set(['get_memory_neighbors', 'remember']);

const WRITE_METHODS = ['post', 'put', 'patch', 'delete'];
type RouteLayer = { route?: { path: string; methods: Record<string, boolean> }; handle?: { stack?: RouteLayer[] } };

/**
 * Records where every router is mounted, so the REST write routes can be read from the registrations.
 * Express keeps no mount path on a layer, only its matcher.
 */
async function recordRouterMounts(): Promise<{ mounts: WeakMap<object, string[]>; restore: () => void }> {
  const express = (await import('express')).default;
  const proto = express.Router.prototype as unknown as { use: (...args: unknown[]) => unknown };
  const original = proto.use;
  const mounts = new WeakMap<object, string[]>();
  proto.use = function use(this: unknown, ...args: unknown[]) {
    const paths = typeof args[0] === 'function' ? ['/'] : ([args[0]].flat() as string[]);
    for (const handle of args.flat()) {
      if (typeof handle === 'function' && Array.isArray((handle as { stack?: unknown }).stack)) {
        mounts.set(handle, [...(mounts.get(handle) ?? []), ...paths]);
      }
    }
    return original.apply(this, args);
  };
  return { mounts, restore: () => void (proto.use = original) };
}

/** `METHOD /path` of every route with one of `methods` under /api and /tools, walking the routers from the app down. */
function restRoutes(stack: RouteLayer[], mounts: WeakMap<object, string[]>, methods = WRITE_METHODS, prefix = ''): string[] {
  const found = new Set<string>();
  for (const layer of stack) {
    if (layer.route) {
      for (const method of Object.keys(layer.route.methods).filter((m) => methods.includes(m))) {
        found.add(`${method.toUpperCase()} ${prefix}${layer.route.path}`);
      }
    } else if (layer.handle?.stack) {
      for (const mount of mounts.get(layer.handle) ?? []) {
        for (const route of restRoutes(layer.handle.stack, mounts, methods, `${prefix}${mount === '/' ? '' : mount}`)) found.add(route);
      }
    }
  }
  return [...found].filter((route) => /^\S+ \/(api|tools)\//.test(route)).sort();
}

/** What a bound token's call to a REST write route must do: write inside its scope, be refused, or either. */
type RestPlan = { path?: (session: string) => string; bodies: (c: { label: string; session: string; seq: () => number }) => Array<Record<string, unknown>>; expect: 'write' | 'refused' | 'either'; order?: number };
const CLAIMED = 'agent-w';
const agentEvent = (type: string, c: { label: string; session: string; seq: () => number; project?: string; process?: string }, scope: Record<string, unknown> = {}) => {
  const n = c.seq();
  return {
    contract_version: 1,
    event_id: `evt-${c.label}-${n}`,
    event_type: type,
    occurred_at: new Date().toISOString(),
    adapter_name: 'codex',
    adapter_version: '1.0.0',
    session_id: c.session,
    sequence_no: n,
    scope: { ...(c.project ? { project_id: c.project } : {}), ...(c.process ? { process_id: c.process } : {}), ...scope },
    payload: {
      SESSION_START: { client_version: '1.0.0', initial_context: PROBE_TEXT },
      USER_PROMPT: { content: PROBE_TEXT, content_format: 'text' },
      PRE_COMPACT: { context_summary: PROBE_TEXT, token_budget: 4096 },
      STOP: { outcome: 'completed', summary: 'Done' },
    }[type],
  };
};
const withAndWithoutOwner = (make: (scope: Record<string, unknown>) => Record<string, unknown>) => [make({ owner_id: CLAIMED }), make({})];
const candidate = { id: 'kc_scope', category: 'learning', content: PROBE_TEXT, reason: 'probe', suggestedMemoryType: 'semantic', tags: [], importance: 0.5, confidence: 0.9 };
const OPERATOR_ONLY: RestPlan = { bodies: () => [{}], expect: 'refused' };
const REST_CALLS: Record<string, RestPlan> = {
  'POST /api/v1/agent/sessions': { order: 0, expect: 'write', bodies: (c) => withAndWithoutOwner((scope) => agentEvent('SESSION_START', c, scope)) },
  'POST /api/v1/agent/observations:ingest': { order: 1, expect: 'write', bodies: (c) => withAndWithoutOwner((scope) => ({ events: [agentEvent('USER_PROMPT', c, scope)] })) },
  'POST /api/v1/agent/sessions/:id\\:pre-compact': { order: 2, expect: 'write', path: (s) => `/api/v1/agent/sessions/${s}:pre-compact`, bodies: (c) => withAndWithoutOwner((scope) => agentEvent('PRE_COMPACT', c, scope)) },
  'POST /api/v1/agent/sessions/:id/injections/:injectionId/usage': { order: 3, expect: 'either', path: (s) => `/api/v1/agent/sessions/${s}/injections/inj_none/usage`, bodies: () => [{ owner_id: CLAIMED }, {}] },
  'POST /api/v1/agent/sessions/:id\\:stop': { order: 4, expect: 'write', path: (s) => `/api/v1/agent/sessions/${s}:stop`, bodies: (c) => withAndWithoutOwner((scope) => agentEvent('STOP', c, scope)) },
  'DELETE /api/v1/agent/sessions/:id': { order: 5, expect: 'write', path: (s) => `/api/v1/agent/sessions/${s}`, bodies: () => [{}] },
  'POST /api/v1/agent/personal\\:persist-approved': {
    expect: 'write',
    path: () => '/api/v1/agent/personal:persist-approved',
    bodies: () => withAndWithoutOwner((scope) => ({ candidates: [candidate], approved_candidate_ids: [candidate.id], ...scope })),
  },
  'POST /api/v1/agent/personal\\:run': { expect: 'either', path: () => '/api/v1/agent/personal:run', bodies: () => [{ user_message: 'scope probe', owner_id: CLAIMED }] },
  'POST /api/v1/agent/transcripts/import': OPERATOR_ONLY,
  'POST /api/v1/agent/provenance': OPERATOR_ONLY,
  'POST /api/v1/agent/memory/promotion-candidates/:candidateId\\:approve': { ...OPERATOR_ONLY, path: () => '/api/v1/agent/memory/promotion-candidates/pc_none:approve' },
  'POST /api/v1/agent/memory/promotion-candidates/:candidateId\\:reject': { ...OPERATOR_ONLY, path: () => '/api/v1/agent/memory/promotion-candidates/pc_none:reject' },
  'POST /api/v1/agent/retention:enforce': OPERATOR_ONLY,
  // 운영자 경로(관리 키)와 브라우저 세션 경로: 묶인 토큰은 통과하지 못해야 한다
  'POST /api/anchors/search': { expect: 'refused', bodies: () => [{ query: 'scope probe', owner_id: CLAIMED }] },
  'POST /api/v1/maintenance/reindex': OPERATOR_ONLY,
  'POST /api/v1/maintenance/backfill-relation-endpoints': OPERATOR_ONLY,
  'POST /api/v1/maintenance/rejection-gate-baseline': OPERATOR_ONLY,
  'POST /api/v1/quality/measure': OPERATOR_ONLY,
  'POST /api/v1/quality/thresholds/init': OPERATOR_ONLY,
  'PUT /api/v1/quality/thresholds/:namespace/:key': { ...OPERATOR_ONLY, path: () => '/api/v1/quality/thresholds/scope/probe' },
  'DELETE /api/v1/quality/thresholds/:namespace/:key': { ...OPERATOR_ONLY, path: () => '/api/v1/quality/thresholds/scope/probe' },
  'POST /tools/:name': { expect: 'write', path: () => '/tools/remember', bodies: () => [{ type: 'semantic', content: PROBE_TEXT, owner_id: CLAIMED }, { type: 'semantic', content: PROBE_TEXT }] },
};

/**
 * 업그레이드 전에 owner 를 주고 시작한 세션(owner agent-w): project 에만 묶인 토큰은 project 만 맞아 이 세션에 닿는다.
 * `status` 는 caller 별 기대 응답이다. project 토큰은 쓰기가 409, 지우기만 된다. 남의 세션이라 agent 토큰은 404.
 */
const LEGACY_SESSION_OWNER = CLAIMED;
const legacySessionId = (caller: Caller) => `ses-legacy-${caller.label.replace('+', '-')}`;
function legacySessionCalls(caller: Caller): Array<{ name: string; method: string; path: string; body: Record<string, unknown> }> {
  const session = legacySessionId(caller);
  const c = { label: `legacy-${caller.label.replace('+', '-')}`, session, seq: (() => { let n = 0; return () => ++n; })() };
  const base = '/api/v1/agent';
  return [
    { name: 'usage', method: 'POST', path: `${base}/sessions/${session}/injections/inj_legacy/usage`, body: {} },
    { name: 'pre-compact', method: 'POST', path: `${base}/sessions/${session}:pre-compact`, body: agentEvent('PRE_COMPACT', c) },
    { name: 'stop', method: 'POST', path: `${base}/sessions/${session}:stop`, body: agentEvent('STOP', c) },
    { name: 'ingest', method: 'POST', path: `${base}/observations:ingest`, body: { events: [agentEvent('USER_PROMPT', c)] } },
    {
      name: 'persist-approved',
      method: 'POST',
      path: `${base}/personal:persist-approved`,
      body: { candidates: [candidate], approved_candidate_ids: [candidate.id], session_id: session },
    },
  ];
}

function insertSession(db: TestDatabaseContext['db'], id: string, owner: string | null, project: string | null): void {
  const at = new Date().toISOString();
  db.prepare(`
    INSERT INTO agent_session (id, adapter_name, adapter_version, contract_version, owner_id, project_id, status, started_at, last_event_at)
    VALUES (?, 'codex', '1.0.0', 1, ?, ?, 'ACTIVE', ?, ?)
  `).run(id, owner, project, at, at);
}
const usageOwners = (db: TestDatabaseContext['db'], injectionId: string) =>
  db.prepare(`SELECT owner_id FROM telemetry_events WHERE request_id = ?`).all(`agent-injection:${injectionId}`);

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
        { id: 'k', secret: SECRET_HANGUL_PROJECT, scopes: SCOPES, project_id: HANGUL_PROJECT },
      ]),
    );
    vi.resetModules();
    ctx = await setupTestDatabase();
    // 배치 작업(앵커 자동 갱신 등)은 호출과 무관하게 행을 쓴다. 호출 전후 DB 비교가 그 행을 호출 탓으로 읽지 않게 멈춘다
    await ctx.services.batchScheduler?.stop();
    await seed(ctx);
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

  it('counts the telemetry ratios and gate verdicts only inside the bound scope', async () => {
    const port = await startRealHttpServer();
    const summary = async (token: string) =>
      JSON.parse(
        rpcPayload((await postJson(port, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_telemetry_summary', arguments: {} } }, token)).body)
          .result!.content![0]!.text!,
      ) as Record<string, Record<string, unknown>>;
    for (const caller of CALLERS) {
      const data = await summary(caller.token);
      // 자기 기억 둘 중 하나만 관계가 있다. 범위를 빼면 범위 밖 관계까지 세어 1 을 넘는다
      expect(data.memory_quality!.relation_coverage_ratio, caller.label).toBe(0.5);
      // 이벤트 행에는 project 가 없어 project 로 묶인 호출은 이벤트 비율과 게이트 판정을 받지 않는다
      const projectBound = caller.label !== 'agent';
      expect(data.memory_quality!.duplicate_write_rate_24h, caller.label).toBe(projectBound ? null : 0);
      expect(data.consolidation_quality!.cluster_processing_efficiency, caller.label).toBeNull();
      expect(data.consolidation_quality!.pipeline_error_count, caller.label).toBe(0);
      expect(data.search_quality!.rejection_decided_count, caller.label).toBe(0);
    }
    // 같은 이벤트가 묶이지 않은 호출에는 보인다: 위 단언이 빈 seed 로 통과하지 않는다
    const all = await summary(SECRET_UNBOUND);
    expect(all.memory_quality!.duplicate_write_rate_24h).toBe(10 / 14);
    expect(all.consolidation_quality!.cluster_processing_efficiency).toBe(0.25);
    expect(all.consolidation_quality!.pipeline_error_count).toBe(2);
    expect(all.search_quality!.rejection_decided_count).toBe(6);
  }, 60_000);

  it('refuses an owner chosen by a project-only token on writes, over /mcp and /tools alike', async () => {
    const port = await startRealHttpServer();
    const mcp = (args: Record<string, unknown>) =>
      postJson(port, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'remember', arguments: args } }, SECRET_PROJECT, HEADER_AGENT);
    const rest = (args: Record<string, unknown>) => postJson(port, args, SECRET_PROJECT, HEADER_AGENT, '/tools/remember');
    const owners = () => ctx!.db.prepare(`SELECT owner_id, project_id FROM memory_item WHERE content LIKE 'owner probe%'`).all();

    expect(rpcPayload((await mcp({ type: 'semantic', content: 'owner probe mcp', owner_id: 'agent-w' })).body).error?.message).toMatch(/owner_id/);
    expect((await rest({ type: 'semantic', content: 'owner probe rest', owner_id: 'agent-w' })).statusCode).toBe(400);
    expect(owners()).toEqual([]);

    expect(succeeded(rpcPayload((await mcp({ type: 'semantic', content: 'owner probe mcp' })).body))).toBe(true);
    expect((await rest({ type: 'semantic', content: 'owner probe rest' })).statusCode).toBe(200);
    expect(owners()).toEqual([
      { owner_id: null, project_id: 'proj-a' },
      { owner_id: null, project_id: 'proj-a' },
    ]);
    // 읽기 도구의 owner 필터는 project 안을 좁힐 뿐이라 받는다
    const read = await postJson(port, { query: 'owner probe', type: 'semantic', owner_id: 'agent-w' }, SECRET_PROJECT, HEADER_AGENT, '/tools/recall');
    expect(read.statusCode, read.body).toBe(200);
    // 전에 헤더 agent 를 owner 로 적은 행은 owner 가 달라 이 토큰이 고치지 않는다(owner 를 바꾸지도 않는다)
    ctx!.db.prepare(
      `INSERT INTO memory_item (id, type, content, importance, privacy_scope, owner_id, project_id, created_at, is_deleted)
       VALUES ('mem_legacy_p', 'semantic', 'legacy probe', 0.8, 'private', ?, 'proj-a', CURRENT_TIMESTAMP, 0)`,
    ).run(HEADER_AGENT);
    // 거부는 없는 기억과 글자 그대로 같은 답이다. 대상과 다른 type 을 보내도 type 을 드러내지 않는다
    for (const type of ['semantic', 'procedural']) {
      for (const update_mode of ['replace', 'incremental', 'versioned']) {
        const answer = async (memory_id: string) =>
          (await mcp({ type, content: 'legacy probe updated', memory_id, update_mode })).body.replaceAll(memory_id, '<id>');
        const refused = await answer('mem_legacy_p');
        expect(refused, `${type} ${update_mode}`).toContain('error');
        expect(refused, `${type} ${update_mode}`).toBe(await answer('mem_none_legacy'));
      }
    }
    expect(ctx!.db.prepare(`SELECT content, owner_id FROM memory_item WHERE id = 'mem_legacy_p'`).get()).toEqual({ content: 'legacy probe', owner_id: HEADER_AGENT });
    // owner 없이 쓴 자기 기억은 agent 헤더만 준 /tools 조회에도 나온다
    const own = await postJson(port, { query: 'owner probe rest', type: 'semantic' }, SECRET_PROJECT, HEADER_AGENT, '/tools/recall');
    expect(own.statusCode, own.body).toBe(200);
    expect(own.body).toContain('owner probe rest');
  }, 60_000);

  it('personal:run reads only the project of a project-bound token', async () => {
    const port = await startRealHttpServer();
    const message = 'prun probe note';
    const unified = ctx!.services.embeddingService!.getUnifiedEmbeddingService();
    const probe = await unified.generateEmbedding(message);
    const provider = unified.getCurrentProviderName()!;
    const vector = encodeFloat32Embedding(probe!.embedding);
    const insertMemory = ctx!.db.prepare(`
      INSERT INTO memory_item (id, type, content, importance, privacy_scope, owner_id, project_id, created_at, is_deleted)
      VALUES (?, 'semantic', ?, 0.8, 'private', 'agent-w', ?, CURRENT_TIMESTAMP, 0)
    `);
    const insertEmbedding = ctx!.db.prepare(`
      INSERT INTO memory_embedding
        (memory_id, embedding_provider, projection_type, embedding, dim, model, dimensions, precision, normalized, version, created_by)
      VALUES (?, ?, 'native', ?, ?, ?, ?, 32, 1, 1, 'test')
    `);
    ctx!.db.transaction(() => {
      for (const [mark, project] of [['PRUNINSIDE', 'proj-a'], ['PRUNOUTSIDE', 'proj-b']] as const) {
        for (let i = 0; i < 2; i += 1) {
          const id = `mem_prun_${mark}_${i}`;
          insertMemory.run(id, `${mark} ${message} ${i}`, project);
          insertEmbedding.run(id, provider, vector, probe!.embedding.length, getEmbeddingModelFilter(provider), probe!.embedding.length);
        }
      }
    })();
    const run = (token: string) => postJson(port, { user_message: message, owner_id: 'agent-w' }, token, undefined, '/api/v1/agent/personal:run');
    const touched = () =>
      (ctx!.db.prepare(`SELECT memory_id FROM meta_memory_stats WHERE memory_id LIKE 'mem_prun_%' ORDER BY memory_id`).all() as Array<{ memory_id: string }>).map((r) => r.memory_id);
    expect(touched()).toEqual([]);
    const bound = await run(SECRET_PROJECT);
    expect(bound.statusCode, bound.body).toBe(200);
    const boundBody = JSON.parse(bound.body) as { knowledgeContext: { itemCount: number } };
    // 읽기 흔적(meta_memory_stats)이 범위 안 행에만 남는다: 범위 안 2건, 범위 밖 2건 중 안쪽만 읽었다
    expect(boundBody.knowledgeContext.itemCount).toBe(2);
    expect(bound.body).not.toContain('PRUNOUTSIDE');
    expect(touched()).toEqual(['mem_prun_PRUNINSIDE_0', 'mem_prun_PRUNINSIDE_1']);
    // 같은 호출이 묶이지 않은 토큰에는 범위 밖 행까지 읽힌다: 위 단언이 빈 통과가 아니다
    const unbound = await run(SECRET_UNBOUND);
    expect(unbound.statusCode, unbound.body).toBe(200);
    expect((JSON.parse(unbound.body) as { knowledgeContext: { itemCount: number } }).knowledgeContext.itemCount).toBe(4);
    expect(touched()).toEqual(['PRUNINSIDE_0', 'PRUNINSIDE_1', 'PRUNOUTSIDE_0', 'PRUNOUTSIDE_1'].map((k) => `mem_prun_${k}`));
  }, 60_000);

  it('refuses every spelling of an owner from a project-only token on writes, over /mcp, /tools and /api/v1/agent', async () => {
    const port = await startRealHttpServer();
    const SPELLINGS = ['owner_id', 'ownerId', 'agent_id', 'agentId'] as const;
    const ownerArgs = (key: string, nested: boolean): Record<string, unknown> => (nested ? { context: { [key]: 'agent-w' } } : { [key]: 'agent-w' });
    const variants = SPELLINGS.flatMap((key) => [
      { key, nested: false, label: key },
      { key, nested: true, label: `context.${key}` },
    ]);
    const count = (sql: string) => (ctx!.db.prepare(sql).get() as { c: number }).c;
    const stored = () => ({
      sessions: count(`SELECT COUNT(*) AS c FROM agent_session`),
      spell: count(`SELECT COUNT(*) AS c FROM memory_item WHERE content LIKE 'spell probe%'`),
      claimed: count(`SELECT COUNT(*) AS c FROM memory_item WHERE owner_id = 'agent-w'`),
    });
    expect(stored()).toEqual({ sessions: 0, spell: 0, claimed: 0 });

    for (const { key, nested, label } of variants) {
      const args = { type: 'semantic', content: `spell probe ${label}`, ...ownerArgs(key, nested) };
      const mcp = await postJson(port, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'remember', arguments: args } }, SECRET_PROJECT, HEADER_AGENT);
      const error = rpcPayload(mcp.body).error?.message ?? '';
      expect(error, `mcp ${label}`).toContain(key);
      const rest = await postJson(port, args, SECRET_PROJECT, HEADER_AGENT, '/tools/remember');
      expect(rest.statusCode, `/tools ${label}: ${rest.body}`).toBe(400);
      expect(rest.body, `/tools ${label}`).toContain(key);
    }
    expect(stored()).toEqual({ sessions: 0, spell: 0, claimed: 0 });

    let sequence = 0;
    const c = (name: string) => ({ label: name, session: `ses-spell-${name}`, seq: () => ++sequence });
    const post = (path: string, body: Record<string, unknown>) => postJson(port, body, SECRET_PROJECT, HEADER_AGENT, path);
    for (const { key, nested, label } of variants) {
      const owner = ownerArgs(key, nested);
      const sessionBodies: Array<[string, Record<string, unknown>]> = [
        ['top level', { ...agentEvent('SESSION_START', c(`top-${label}`)), ...owner }],
        ['scope', agentEvent('SESSION_START', c(`scope-${label}`), owner)],
      ];
      for (const [place, body] of sessionBodies) {
        const response = await post('/api/v1/agent/sessions', body);
        expect(response.statusCode, `sessions ${place} ${label}: ${response.body}`).toBe(403);
        expect(response.body, `sessions ${place} ${label}`).toContain(key);
      }
      const ingest = await post('/api/v1/agent/observations:ingest', { events: [agentEvent('USER_PROMPT', c(`ingest-${label}`), owner)] });
      expect(ingest.statusCode, `ingest ${label}: ${ingest.body}`).toBe(403);
      expect(ingest.body, `ingest ${label}`).toContain(key);
    }
    expect(stored()).toEqual({ sessions: 0, spell: 0, claimed: 0 });

    // 대조: owner 없이는 같은 라우트가 통과해 위 거절이 다른 이유가 아니다
    const control = await post('/api/v1/agent/sessions', agentEvent('SESSION_START', c('control')));
    expect(control.statusCode, control.body).toBeLessThan(300);
    expect(ctx!.db.prepare(`SELECT owner_id, project_id FROM agent_session`).all()).toEqual([{ owner_id: null, project_id: 'proj-a' }]);
  }, 60_000);

  it('checks an owner or project given inside filters like one given at the top level, over /mcp and /tools', async () => {
    const port = await startRealHttpServer();
    const calls: Array<[Caller, string, Record<string, unknown>]> = CALLERS.flatMap((caller) => [
      [caller, 'remember', { type: 'semantic', content: `filters probe ${caller.label}` }],
      ...(caller.writes.owner ? [[caller, 'get_relations', { memory_id: caller.own }] as [Caller, string, Record<string, unknown>]] : []),
    ]);
    for (const [caller, name, base] of calls) {
      for (const spelling of ['owner_id', 'ownerId']) {
        const args = { ...base, filters: { [spelling]: 'agent-w' } };
        const label = `${caller.label} ${name} filters.${spelling}`;
        const mcp = await postJson(port, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, caller.token, headerAgentOf(caller));
        expect(rpcPayload(mcp.body).error?.message ?? '', `mcp ${label}`).toContain('owner_id');
        const rest = await postJson(port, args, caller.token, headerAgentOf(caller), `/tools/${name}`);
        expect({ label, status: rest.statusCode, names: rest.body.includes('owner_id') }).toEqual({ label, status: 400, names: true });
      }
    }
    expect(ctx!.db.prepare(`SELECT COUNT(*) AS c FROM memory_item WHERE content LIKE 'filters probe%' OR owner_id = 'agent-w'`).get()).toEqual({ c: 0 });

    // project 도 같다: 다른 project 는 400, 묶인 project 는 꼴(NFC, NFD)과 무관하게 통과한다
    const hangul = { label: 'hangul project', token: SECRET_HANGUL_PROJECT, own: '', own2: '', writes: { owner: null, project: HANGUL_PROJECT } } as Caller;
    for (const caller of [...CALLERS.filter((c) => c.writes.project), hangul]) {
      const recall = (project: string) => ({ query: 'scope probe', type: 'semantic', filters: { project_id: project } });
      const other = await postJson(port, recall('proj-z'), caller.token, headerAgentOf(caller), '/tools/recall');
      expect({ caller: caller.label, status: other.statusCode, names: other.body.includes('project_id') }).toEqual({ caller: caller.label, status: 400, names: true });
      for (const form of ['NFC', 'NFD'] as const) {
        const own = await postJson(port, recall(caller.writes.project!.normalize(form)), caller.token, headerAgentOf(caller), '/tools/recall');
        expect({ caller: caller.label, form, status: own.statusCode }).toEqual({ caller: caller.label, form, status: 200 });
      }
    }
  }, 60_000);

  it('records only the owner it writes in the audit target, whatever owner or URI the call names', async () => {
    const port = await startRealHttpServer();
    const variants = [{ owner_id: 'agent-w' }, { uri: 'memento://agent-w/memory/mem_x' }, { target_uri: 'memento://agent-w/memory/mem_x' }];
    for (const caller of CALLERS) {
      for (const [name, base] of [['get_relations', { memory_id: caller.own }], ['get_memory_neighbors', { memory_id: caller.own }], ['recall', { query: 'scope probe', type: 'semantic' }]] as const) {
        for (const variant of variants) {
          const args = { ...base, ...variant };
          await postJson(port, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, caller.token, headerAgentOf(caller));
          await postJson(port, args, caller.token, headerAgentOf(caller), `/tools/${name}`);
        }
      }
      // agent 에 묶인 토큰이 다른 agent 를 헤더로 대면 인증 단계에서 403 이다. 그 감사 행도 토큰의 바인딩을 적는다
      if (caller.writes.owner) {
        const denied = await postJson(port, { query: 'scope probe', type: 'semantic', owner_id: 'agent-w', uri: 'memento://agent-w/memory/mem_x' }, caller.token, HEADER_AGENT, '/tools/recall');
        expect({ caller: caller.label, status: denied.statusCode }).toEqual({ caller: caller.label, status: 403 });
      }
    }
    const rows = ctx!.db.prepare(`SELECT tool_or_endpoint, owner_id, agent_id, target_uri FROM audit_log`).all() as Row[];
    expect(rows.filter((row) => row.target_uri !== null).length).toBeGreaterThan(0);
    expect(rows.filter((row) => CLAIMED_OWNERS.some((claimed) => JSON.stringify(row).includes(claimed)))).toEqual([]);
  }, 60_000);

  it('keeps the writes of a project token unchanged when project scope is off, over /mcp, /tools and WebSocket', async () => {
    // 꺼진 설치에서 project 바인딩은 없다: 요청 owner 와 헤더 agent 를 전처럼 적는다
    vi.stubEnv('MEMENTO_PROJECT_SCOPE_ENABLED', 'false');
    vi.resetModules();
    const port = await startRealHttpServer();
    const remember = (content: string, owner?: string) => ({ type: 'semantic', content, ...(owner ? { owner_id: owner } : {}) });
    const mcp = (args: Record<string, unknown>) =>
      postJson(port, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'remember', arguments: args } }, SECRET_PROJECT, HEADER_AGENT);
    expect(rpcPayload((await mcp(remember('flag off mcp', 'agent-w'))).body).error).toBeUndefined();
    expect(rpcPayload((await mcp(remember('flag off mcp header'))).body).error).toBeUndefined();
    expect((await postJson(port, remember('flag off tools', 'agent-w'), SECRET_PROJECT, HEADER_AGENT, '/tools/remember')).statusCode).toBe(200);
    const { default: WebSocket } = await import('ws');
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`, { headers: { Authorization: `Bearer ${SECRET_PROJECT}` } });
    const reply = await new Promise<string>((resolve, reject) => {
      ws.on('error', reject);
      ws.on('open', () => ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'remember', arguments: remember('flag off ws', 'agent-w') } })));
      ws.on('message', (data) => resolve(data.toString()));
    });
    ws.close();
    expect(reply).not.toContain('"error"');
    const owners = ctx!.db.prepare(`SELECT content, owner_id FROM memory_item WHERE content LIKE 'flag off %' ORDER BY content`).all();
    expect(owners).toEqual([
      { content: 'flag off mcp', owner_id: 'agent-w' },
      { content: 'flag off mcp header', owner_id: HEADER_AGENT },
      { content: 'flag off tools', owner_id: 'agent-w' },
      { content: 'flag off ws', owner_id: 'agent-w' },
    ]);
    // 꺼진 설치의 project 토큰은 묶이지 않은 호출과 같다: owner 가 있는 세션에도 전처럼 쓰고 owner 는 세션의 것이다
    insertSession(ctx!.db, 'ses-flag-off', 'agent-w', 'proj-a');
    const usage = await postJson(port, {}, SECRET_PROJECT, undefined, '/api/v1/agent/sessions/ses-flag-off/injections/inj_flag_off/usage');
    expect(usage.statusCode, usage.body).toBe(202);
    expect(usageOwners(ctx!.db, 'inj_flag_off')).toEqual([{ owner_id: 'agent-w' }]);
  }, 60_000);

  it('keeps usage records of unbound and agent-bound tokens on sessions that have an owner', async () => {
    const port = await startRealHttpServer();
    insertSession(ctx!.db, 'ses-owned-w', 'agent-w', 'proj-a');
    insertSession(ctx!.db, 'ses-owned-a', 'agent-a', null);
    const usage = (token: string, session: string, injection: string) =>
      postJson(port, {}, token, undefined, `/api/v1/agent/sessions/${session}/injections/${injection}/usage`);
    expect((await usage(SECRET_UNBOUND, 'ses-owned-w', 'inj_unbound')).statusCode).toBe(202);
    expect(usageOwners(ctx!.db, 'inj_unbound')).toEqual([{ owner_id: 'agent-w' }]);
    expect((await usage(SECRET_AGENT, 'ses-owned-a', 'inj_agent')).statusCode).toBe(202);
    expect(usageOwners(ctx!.db, 'inj_agent')).toEqual([{ owner_id: 'agent-a' }]);
    // project 에만 묶인 토큰은 owner 가 없는 자기 project 세션에는 쓴다
    insertSession(ctx!.db, 'ses-ownerless', null, 'proj-a');
    expect((await usage(SECRET_PROJECT, 'ses-ownerless', 'inj_project')).statusCode).toBe(202);
    expect(usageOwners(ctx!.db, 'inj_project')).toEqual([{ owner_id: null }]);
    // 읽기는 owner 가 있는 세션에도 된다
    const read = await postJson(port, {}, SECRET_PROJECT, undefined, '/api/v1/agent/sessions/ses-owned-w', 'GET');
    expect(read.statusCode, read.body).toBe(200);
  }, 60_000);

  it('checks a session id padded with spaces as the handler reads it, trimmed', async () => {
    const port = await startRealHttpServer();
    insertSession(ctx!.db, 'ses-other', 'agent-b', 'proj-b');
    insertSession(ctx!.db, 'ses-legacy-pad', 'agent-w', 'proj-a');
    const exists = (id: string) => ctx!.db.prepare(`SELECT 1 FROM agent_session WHERE id = ?`).get(id) !== undefined;
    const call = (token: string, method: string, path: string, body: Record<string, unknown> = {}) =>
      postJson(port, body, token, token === SECRET_PROJECT ? HEADER_AGENT : undefined, `/api/v1/agent${path}`, method);
    for (const token of [SECRET_AGENT, SECRET_PROJECT, SECRET_AGENT_PROJECT]) {
      for (const padded of ['%20ses-other', 'ses-other%20']) {
        for (const [method, path] of [['GET', `/sessions/${padded}`], ['GET', `/sessions/${padded}/export`], ['GET', `/sessions/${padded}/observations`], ['DELETE', `/sessions/${padded}`]]) {
          const response = await call(token, method!, path!);
          expect(response.statusCode, `${method} ${path}: ${response.body.slice(0, 160)}`).toBe(404);
        }
      }
    }
    expect(exists('ses-other')).toBe(true);
    const usage = await call(SECRET_PROJECT, 'POST', '/sessions/ses-legacy-pad%20/injections/inj_pad/usage');
    expect(usage.statusCode, usage.body).toBe(409);
    expect(usageOwners(ctx!.db, 'inj_pad')).toEqual([]);
    const persist = await call(SECRET_PROJECT, 'POST', '/personal:persist-approved', {
      candidates: [candidate], approved_candidate_ids: [candidate.id], session_id: ' ses-legacy-pad',
    });
    expect(persist.statusCode, persist.body).toBe(409);
    // 읽기 라우트는 쓰지 않으니 예전 세션 id 를 실어도 409 가 아니다
    const run = await call(SECRET_PROJECT, 'POST', '/personal:run', { user_message: 'scope probe', session_id: 'ses-legacy-pad' });
    expect(run.statusCode, run.body).toBe(200);
  }, 60_000);

  it('refuses operator routes to a project-only token as before, even with an old session id in the body', async () => {
    const port = await startRealHttpServer();
    insertSession(ctx!.db, 'ses-legacy-op', 'agent-w', 'proj-a');
    for (const path of ['/provenance', '/memory/promotion-candidates/cand_none:approve', '/memory/promotion-candidates/cand_none:reject']) {
      const response = await postJson(port, { session_id: 'ses-legacy-op' }, SECRET_PROJECT, HEADER_AGENT, `/api/v1/agent${path}`);
      expect(response.statusCode, `${path}: ${response.body.slice(0, 160)}`).toBe(403);
    }
  }, 60_000);

  it('calls every REST write route the server registers with every kind of bound token', async () => {
    const recorder = await recordRouterMounts();
    let port: number;
    try {
      port = await startRealHttpServer();
    } finally {
      recorder.restore();
    }
    const { __test } = await import('./http-server.js');
    const stack = (__test.getApp() as unknown as { router: { stack: RouteLayer[] } }).router.stack;
    const routes = restRoutes(stack, recorder.mounts);
    // 새 /api/v1/agent 읽기 라우트는 AGENT_READS 에 부르는 법이 생길 때까지 여기서 실패한다
    expect(Object.keys(AGENT_READS).sort()).toEqual(restRoutes(stack, recorder.mounts, ['get']).filter((route) => route.startsWith('GET /api/v1/agent/')));
    expect(routes).toEqual(expect.arrayContaining(['POST /api/v1/agent/sessions', 'POST /tools/:name']));
    // 새 쓰기 라우트는 REST_CALLS 에 부르는 법이 생길 때까지 여기서 실패한다
    expect(Object.keys(REST_CALLS).sort()).toEqual(routes);
    seedOtherOwnerShares(ctx!.db, CALLERS.map(sweepSessionOf));
    const tables = scopedTables(ctx!.db);
    const problems: string[] = [];
    const order = [...routes].sort((a, b) => (REST_CALLS[a]!.order ?? 9) - (REST_CALLS[b]!.order ?? 9));
    for (const caller of CALLERS) {
      let sequence = 0;
      const c = { label: caller.label, session: sweepSessionOf(caller), seq: () => ++sequence, project: eventProjectOf(caller), process: EVENT_PROCESS };
      for (const route of order) {
        const plan = REST_CALLS[route]!;
        const [method, path] = route.split(' ') as [string, string];
        let succeeded = 0;
        let last = '';
        for (const body of plan.bodies(c)) {
          const where = `${caller.label} ${route} ${JSON.stringify(body)}`;
          const before = snapshot(ctx!.db, tables);
          const response = await postJson(port, body, caller.token, headerAgentOf(caller), plan.path?.(c.session) ?? path, method);
          for (const found of writesOutsideScope(ctx!.db, before, snapshot(ctx!.db, tables), caller.writes)) problems.push(`${where}: wrote ${found}`);
          problems.push(...restAnswerProblems(ctx!.db, response.body, caller.writes).map((found) => `${where}: ${found}`));
          if (response.statusCode < 300) succeeded++;
          last = `${response.statusCode} ${response.body.slice(0, 200)}`;
          if (plan.expect === 'refused' && response.statusCode < 300) problems.push(`${where}: not refused`);
          // 묶인 토큰은 다른 owner 를 고를 수 없다: 조용히 바꿔 저장하지 않고 거절한다
          if (plan.expect === 'write' && JSON.stringify(body).includes(`"owner_id":"${CLAIMED}"`) && response.statusCode < 300) {
            problems.push(`${where}: accepted a claimed owner`);
          }
        }
        if (plan.expect === 'write' && succeeded === 0) problems.push(`${caller.label} ${route}: no successful call, last ${last}`);
        if (route === 'POST /api/v1/agent/sessions/:id\\:pre-compact') problems.push(...(await agentReadProblems(ctx!.db, port, caller, c.session)));
      }
    }
    // 예전 세션: 새 코드는 이런 세션을 만들지 못하므로 직접 넣는다. 전역 seed 는 건드리지 않는다
    for (const caller of CALLERS) insertSession(ctx!.db, legacySessionId(caller), LEGACY_SESSION_OWNER, caller.writes.project ?? null);
    for (const caller of CALLERS) {
      const isProjectToken = caller.label === 'project';
      for (const call of legacySessionCalls(caller)) {
        const where = `legacy ${caller.label} ${call.name}`;
        const before = snapshot(ctx!.db, tables);
        const response = await postJson(port, call.body, caller.token, isProjectToken ? HEADER_AGENT : undefined, call.path, call.method);
        for (const found of writesOutsideScope(ctx!.db, before, snapshot(ctx!.db, tables), caller.writes)) problems.push(`${where}: wrote ${found}`);
        const expected = isProjectToken ? 409 : 404;
        if (response.statusCode !== expected) problems.push(`${where}: expected ${expected}, got ${response.statusCode} ${response.body.slice(0, 160)}`);
      }
      // 지우기는 owner 와 상관없이 project 가 맞으면 된다: 새 owner 로 다시 시작하려면 닫을 길이 있어야 한다
      const deleted = await postJson(port, {}, caller.token, isProjectToken ? HEADER_AGENT : undefined, `/api/v1/agent/sessions/${legacySessionId(caller)}`, 'DELETE');
      const gone = ctx!.db.prepare(`SELECT 1 FROM agent_session WHERE id = ?`).get(legacySessionId(caller)) === undefined;
      if (isProjectToken) {
        if (deleted.statusCode !== 204 || !gone) problems.push(`legacy ${caller.label} delete: expected 204 and a deleted session, got ${deleted.statusCode}, gone=${gone}`);
      } else if (deleted.statusCode !== 404 || gone) {
        problems.push(`legacy ${caller.label} delete: expected 404 and a kept session, got ${deleted.statusCode}, gone=${gone}`);
      }
    }
    expect(problems).toEqual([]);
    // 쓰기 검사가 모두 거부돼서 통과한 것이 아니다: 묶인 토큰마다 자기 범위에 기억을 만들었다(세션은 DELETE 로 지웠다)
    const probes = ctx!.db.prepare(`SELECT DISTINCT owner_id, project_id FROM memory_item WHERE content = ?`).all(PROBE_TEXT);
    expect(probes).toEqual(
      expect.arrayContaining(CALLERS.map((c) => expect.objectContaining({ owner_id: c.writes.owner, project_id: c.writes.project ?? null }))),
    );
  }, 180_000);

  it('pins every scope value a bound token may send to the bound value, over tools and session routes', async () => {
    const port = await startRealHttpServer();
    ctx!.db.prepare(`
      INSERT INTO memory_item (id, type, content, importance, privacy_scope, owner_id, project_id, created_at, is_deleted, tags)
      VALUES ('mem_out_brief', 'semantic', 'OUTSCOPEMARK project brief', 0.8, 'private', 'agent-b', 'proj-b', CURRENT_TIMESTAMP, 0, '["project-brief"]')
    `).run();
    // 같은 project 안 다른 owner 의 브리프: agent+project 토큰이 owner 범위를 넘는지 본다
    ctx!.db.prepare(`
      INSERT INTO memory_item (id, type, content, importance, privacy_scope, owner_id, project_id, created_at, is_deleted, tags)
      VALUES ('mem_out_brief_c', 'semantic', 'OUTSCOPEMARK project brief', 0.8, 'private', 'agent-b', 'proj-c', CURRENT_TIMESTAMP, 0, '["project-brief"]')
    `).run();
    insertSession(ctx!.db, 'ses-other', 'agent-b', 'proj-b');
    const tables = scopedTables(ctx!.db);
    const problems: string[] = [];
    // 막혀서 통과한 것이 아니다: 고정된 값으로 정상 응답해야 한다
    const check = (where: string, response: { statusCode: number; body: string }, mcp = false) => {
      if (response.statusCode !== 200 || (mcp && !succeeded(rpcPayload(response.body)))) problems.push(`${where}: not answered ${response.statusCode} ${response.body.slice(0, 120)}`);
      for (const text of [...OUT_OF_SCOPE_TEXT, 'ses-other']) if (response.body.includes(text)) problems.push(`${where}: ${response.statusCode} ${text}`);
    };
    for (const caller of CALLERS) {
      const header = caller.writes.owner === null ? HEADER_AGENT : undefined;
      // project 에만 묶인 토큰은 project_id 로 다른 project 를 못 고르므로 자기 project 를 준다
      const project = caller.writes.project ?? 'proj-b';
      const owner = caller.writes.owner ?? HEADER_AGENT;
      const toolCalls: Array<[string, Record<string, unknown>]> = [
        ['recall', { query: 'scope probe', type: 'procedural', owner_id: [] }],
        ['recall', { query: 'OUTSCOPEMARK project brief', type: 'semantic', owner_id: [] }],
        ['recall', { query: 'scope probe', type: 'procedural', owner_id: [owner] }],
        ['memory_injection', { query: 'scope probe', owner_id: [], project_id: project, include_project_brief: true }],
      ];
      for (const [name, args] of toolCalls) {
        const label = `${caller.label} ${name} ${JSON.stringify(args)}`;
        check(`${label} /mcp`, await postJson(port, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, caller.token, header), true);
        check(`${label} /tools`, await postJson(port, args, caller.token, header, `/tools/${name}`));
        check(`${label} /tools percent`, await postJson(port, args, caller.token, header, `/tools/${name.replace('r', '%72').replace('m', '%6D')}`));
      }
      const ownQuery = [
        `owner_id=${owner}&owner_id=${owner}`,
        `project_id=${project}&project_id=${project}`,
        `owner_id=${owner}&owner_id=${owner}&project_id=${project}&project_id=${project}`,
      ];
      for (const query of ownQuery) {
        const response = await postJson(port, {}, caller.token, header, `/api/v1/agent/sessions?${query}`, 'GET');
        check(`${caller.label} GET /api/v1/agent/sessions?${query}`, response);
      }

      // 등록 도구 전부에 묶인 값과 같은 범위 값을 더한다. 새 도구는 CALLS 에 오르면 여기에도 걸린다
      const scopeValues: Array<Record<string, unknown>> = [
        { owner_id: [] },
        ...(caller.writes.owner ? [{ owner_id: [caller.writes.owner] }] : []),
        ...(caller.writes.project ? [{ project_id: [] }, { project_id: [caller.writes.project] }] : []),
      ];
      const tools = Object.entries(CALLS).filter(([, plan]) => !plan.refused).sort(([, a], [, b]) => (a.order ?? 1) - (b.order ?? 1));
      for (const [name, plan] of tools) {
        for (const [index, makeArgs] of plan.args.entries()) {
          for (const extra of scopeValues) {
            const args = { ...makeArgs({ own: caller.own, own2: caller.own2, ...MISSING_IDS }), ...extra };
            const where = `${caller.label} ${name}#${index} ${JSON.stringify(extra)}`;
            const before = snapshot(ctx!.db, tables);
            const rpc = rpcPayload((await postJson(port, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, caller.token, header)).body);
            for (const found of writesOutsideScope(ctx!.db, before, snapshot(ctx!.db, tables), caller.writes)) problems.push(`${where}: wrote ${found}`);
            const answer = { result: toolBody(rpc), error: rpc.error };
            const sent = Object.values(args).flat().filter((v): v is string => typeof v === 'string');
            const text = sent.reduce((t, value) => t.replaceAll(value, ''), JSON.stringify(answer));
            for (const mark of [...OUT_OF_SCOPE_TEXT, 'ses-other']) if (text.includes(mark)) problems.push(`${where}: text ${mark}`);
            for (const id of idsOutsideScope(ctx!.db, answer, caller.writes, sent)) problems.push(`${where}: id ${id}`);
            // 묶인 project 는 모든 도구에서 묶인 값 하나로 바뀌므로 그 인자가 입력 오류를 내지 않는다
            if ('project_id' in extra && !succeeded(rpc) && text.includes('project_id')) problems.push(`${where}: refused ${text.slice(0, 160)}`);
          }
        }
      }

      // 세션 시작 이벤트의 scope 도 묶인 값으로 저장된다
      const pinScopes: Array<Record<string, unknown>> = [
        { owner_id: [], ...(caller.writes.project ? { project_id: [] } : {}) },
        { ...(caller.writes.owner ? { owner_id: [caller.writes.owner] } : {}), ...(caller.writes.project ? { project_id: [caller.writes.project] } : {}) },
      ];
      for (const [i, scope] of pinScopes.entries()) {
        const session = `ses-pin-${caller.label.replace('+', '-')}-${i}`;
        const response = await postJson(port, agentEvent('SESSION_START', { label: `pin-${session}`, session, seq: () => 1 }, scope), caller.token, header, '/api/v1/agent/sessions');
        const row = ctx!.db.prepare(`SELECT owner_id, project_id FROM agent_session WHERE id = ?`).get(session);
        const expected = { owner_id: caller.writes.owner, project_id: caller.writes.project ?? null };
        if (response.statusCode !== 201 || JSON.stringify(row) !== JSON.stringify(expected)) {
          problems.push(`${caller.label} session scope ${JSON.stringify(scope)}: ${response.statusCode} ${JSON.stringify(row)}`);
        }
      }
    }
    expect(problems).toEqual([]);
  }, 600_000);

  it('answers an out-of-scope id in any spelling like a missing id, over /mcp, /tools and session routes', async () => {
    const port = await startRealHttpServer();
    // 한글 id 는 NFD 변형을 만들 수 있는 범위 밖 행이다
    const hangul = { other: 'mem_밖_0', other2: 'mem_밖_1' };
    const hangulMissing = { other: 'mem_없음_0', other2: 'mem_없음_1' };
    const insert = ctx!.db.prepare(`
      INSERT INTO memory_item (id, type, content, importance, privacy_scope, owner_id, project_id, created_at, is_deleted)
      VALUES (?, 'procedural', ?, 0.8, 'private', 'agent-b', 'proj-b', CURRENT_TIMESTAMP, 0)
    `);
    for (const id of Object.values(hangul)) insert.run(id, `OUTSCOPEMARK ${PROBE_TEXT} ${id}`);
    insertSession(ctx!.db, 'ses-other', 'agent-b', 'proj-b');
    insertSession(ctx!.db, 'ses-밖', 'agent-b', 'proj-b');

    type Variant = { name: string; id: (id: string) => unknown; numbers?: true };
    const VARIANTS: Array<{ variant: Variant; out: { other: string; other2: string }; missing: { other: string; other2: string } }> = [
      { variant: { name: 'padded', id: (id) => ` ${id} ` }, out: OUT_OF_SCOPE_IDS[0]!, missing: MISSING_IDS },
      { variant: { name: 'upper', id: (id) => id.toUpperCase() }, out: OUT_OF_SCOPE_IDS[0]!, missing: MISSING_IDS },
      { variant: { name: 'array', id: (id) => [id] }, out: OUT_OF_SCOPE_IDS[0]!, missing: MISSING_IDS },
      { variant: { name: 'number as string', id: (id) => id, numbers: true }, out: OUT_OF_SCOPE_IDS[0]!, missing: MISSING_IDS },
      { variant: { name: 'nfd', id: (id) => id.normalize('NFD') }, out: hangul, missing: hangulMissing },
    ];
    const tables = scopedTables(ctx!.db);
    const problems: string[] = [];
    const stringifyNumbers = (args: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(args).map(([k, v]) => [k, typeof v === 'number' ? String(v) : v]));

    for (const caller of CALLERS) {
      const header = caller.writes.owner === null ? HEADER_AGENT : undefined;
      for (const transport of ['/mcp', '/tools'] as const) {
        const send = async (name: string, args: Record<string, unknown>, where: string) => {
          const before = snapshot(ctx!.db, tables);
          const response = transport === '/mcp'
            ? await postJson(port, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, caller.token, header)
            : await postJson(port, args, caller.token, header, `/tools/${name}`);
          for (const found of writesOutsideScope(ctx!.db, before, snapshot(ctx!.db, tables), caller.writes)) problems.push(`${where}: wrote ${found}`);
          return response.body;
        };
        for (const [name, plan] of Object.entries(CALLS)) {
          if (plan.refused) continue;
          for (const [index, makeArgs] of plan.args.entries()) {
            for (const { variant, out, missing } of VARIANTS) {
              const shape = (ids: { other: string; other2: string }) => {
                const args = makeArgs({ own: caller.own, own2: caller.own2, ...(ids as Ids) });
                if (variant.numbers) return stringifyNumbers(args);
                // 범위 밖(또는 없는) id 가 들어간 칸만 변형한다(배열 안의 id 도)
                const mark = (value: unknown): unknown =>
                  typeof value === 'string' && Object.values(ids).includes(value) ? variant.id(value)
                    : Array.isArray(value) ? value.map(mark) : value;
                return Object.fromEntries(Object.entries(args).map(([k, v]) => [k, mark(v)]));
              };
              const outArgs = shape(out);
              const missingArgs = shape(missing);
              if (JSON.stringify(outArgs) === JSON.stringify(missingArgs)) continue;
              const where = `${caller.label} ${transport} ${name}#${index} ${variant.name} ${JSON.stringify(outArgs)}`;
              const outBody = await send(name, outArgs, where);
              const missingBody = await send(name, missingArgs, `${where} (missing)`);
              const ids = [...new Set([out, missing].flatMap((set) => Object.values(set).flatMap((id) => [id, String(variant.id(id)), JSON.stringify(variant.id(id))])))]
                .sort((a, b) => b.length - a.length);
              const strip = (text: string) => ids.reduce((t, id) => t.replaceAll(id, ''), text);
              for (const text of OUT_OF_SCOPE_TEXT) if (strip(outBody).includes(text)) problems.push(`${where}: text ${text}`);
              if (normalize(outBody, ids) !== normalize(missingBody, ids)) problems.push(`${where}: answers differently than for a missing id`);
            }
          }
        }
      }
    }

    // 세션 경로: path 의 id 는 처리기가 trim 하고 Express 가 percent-decoding 한다
    const percent = (id: string) => [...Buffer.from(id, 'utf8')].map((b) => `%${b.toString(16).toUpperCase().padStart(2, '0')}`).join('');
    const sessionVariants: Array<[string, (id: string) => string]> = [
      ['padded', (id) => `%20${encodeURIComponent(id)}%20`],
      ['upper', (id) => encodeURIComponent(id.toUpperCase())],
      ['nfd', (id) => encodeURIComponent(id.normalize('NFD'))],
      ['percent', percent],
    ];
    for (const caller of CALLERS) {
      const header = caller.writes.owner === null ? HEADER_AGENT : undefined;
      for (const [variant, encode] of sessionVariants) {
        for (const [other, missing] of [['ses-other', 'ses-none'], ['ses-밖', 'ses-없음']] as const) {
          for (const [method, suffix] of [['GET', ''], ['GET', '/export'], ['GET', '/observations'], ['GET', '/injections'], ['POST', '/injections/inj_variant/usage'], ['DELETE', '']] as const) {
            const where = `${caller.label} ${method} /sessions/{${other}}${suffix} ${variant}`;
            const before = snapshot(ctx!.db, tables);
            const outResponse = await postJson(port, {}, caller.token, header, `/api/v1/agent/sessions/${encode(other)}${suffix}`, method);
            for (const found of writesOutsideScope(ctx!.db, before, snapshot(ctx!.db, tables), caller.writes)) problems.push(`${where}: wrote ${found}`);
            const missingResponse = await postJson(port, {}, caller.token, header, `/api/v1/agent/sessions/${encode(missing)}${suffix}`, method);
            const ids = [other, missing, other.normalize('NFD'), missing.normalize('NFD'), other.toUpperCase(), missing.toUpperCase()];
            if (outResponse.statusCode !== missingResponse.statusCode || normalize(outResponse.body, ids) !== normalize(missingResponse.body, ids)) {
              problems.push(`${where}: ${outResponse.statusCode} ${outResponse.body.slice(0, 120)} vs missing ${missingResponse.statusCode}`);
            }
          }
        }
      }
    }
    expect(problems).toEqual([]);
    expect(ctx!.db.prepare(`SELECT COUNT(*) AS c FROM agent_session WHERE id IN ('ses-other', 'ses-밖')`).get()).toEqual({ c: 2 });
    expect(ctx!.db.prepare(`SELECT COUNT(*) AS c FROM memory_item WHERE id IN ('mem_밖_0', 'mem_밖_1') AND COALESCE(is_deleted, 0) = 0`).get()).toEqual({ c: 2 });
  }, 600_000);

  it('injects only its own owner\'s memories to a token bound to an agent, and the bound project\'s shares to a token bound only to a project', async () => {
    const port = await startRealHttpServer();
    const insert = ctx!.db.prepare(`
      INSERT INTO memory_item (id, type, content, importance, privacy_scope, owner_id, project_id, created_at, is_deleted)
      VALUES (?, 'semantic', ?, 0.8, ?, ?, ?, CURRENT_TIMESTAMP, 0)
    `);
    const copyEmbedding = ctx!.db.prepare(`
      INSERT INTO memory_embedding (memory_id, embedding_provider, projection_type, embedding, dim, model, dimensions, precision, normalized, version, created_by)
      SELECT ?, embedding_provider, projection_type, embedding, dim, model, dimensions, precision, normalized, version, created_by
      FROM memory_embedding WHERE memory_id = 'mem_own_p2'
    `);
    const rows: Array<[string, string, string | null, string | null]> = [];
    for (const project of ['proj-a', 'proj-c']) {
      for (const privacy of ['private', 'team', 'public']) rows.push([`mem_share_${project}_b_${privacy}`, privacy, 'agent-b', project]);
    }
    for (const privacy of ['team', 'public']) rows.push([`mem_share_proj-c_c_${privacy}`, privacy, 'agent-c', 'proj-c']);
    for (const project of ['proj-a', 'proj-c']) {
      for (const privacy of ['team', 'public']) rows.push([`mem_share_${project}_none_${privacy}`, privacy, null, project]);
    }
    rows.push(['mem_share_none_c_private', 'private', 'agent-c', null]);
    for (const [id, privacy, owner, project] of rows) {
      insert.run(id, `${PROBE_TEXT} ${id}`, privacy, owner, project);
      copyEmbedding.run(id);
    }
    const unbound = { label: 'unbound', token: SECRET_UNBOUND, own: 'mem_own_p', own2: 'mem_own_p2', writes: { owner: null, project: 'proj-a' } } as Caller;
    const expected: Record<string, { picked: string[]; absent: string[] }> = {
      // agent 와 project 를 묶은 토큰: 자기 owner 의 private, team, public 과 project 없는 자기 기억만
      'agent+project': {
        picked: ['mem_share_proj-c_c_team', 'mem_share_proj-c_c_public', 'mem_share_none_c_private'],
        absent: ['mem_share_proj-c_b_private', 'mem_share_proj-c_b_team', 'mem_share_proj-c_b_public', 'mem_share_proj-c_none_team', 'mem_share_proj-c_none_public'],
      },
      // project 에만 묶인 토큰과 묶지 않은 호출은 전과 같다: 그 project 의 남의 team, public 을 고른다
      project: { picked: ['mem_share_proj-a_b_team', 'mem_share_proj-a_b_public', 'mem_share_proj-a_none_team', 'mem_share_proj-a_none_public'], absent: ['mem_share_proj-a_b_private'] },
      unbound: { picked: ['mem_share_proj-a_b_team', 'mem_share_proj-a_b_public', 'mem_share_proj-a_none_team', 'mem_share_proj-a_none_public'], absent: ['mem_share_proj-a_b_private'] },
    };
    for (const caller of [...CALLERS.filter((c) => c.writes.project), unbound]) {
      const tag = caller.label.replace('+', '-');
      const c = { label: `share-${tag}`, session: `ses-share-${tag}`, seq: (() => { let n = 0; return () => ++n; })(), project: caller.writes.project };
      const start = await postJson(port, agentEvent('SESSION_START', c), caller.token, headerAgentOf(caller), '/api/v1/agent/sessions');
      const compact = await postJson(port, agentEvent('PRE_COMPACT', c), caller.token, headerAgentOf(caller), `/api/v1/agent/sessions/${c.session}:pre-compact`);
      const read = await postJson(port, {}, caller.token, headerAgentOf(caller), `/api/v1/agent/sessions/${c.session}/injections`, 'GET');
      type Bundle = { items?: Array<{ memory_id: string }>; exclusions?: Array<{ memory_id: string; duplicate_of?: string }> } | null | undefined;
      const selected = (bundle: Bundle) => (bundle?.items ?? []).map((item) => item.memory_id);
      const listed = (bundle: Bundle) => [
        ...selected(bundle),
        ...(bundle?.exclusions ?? []).flatMap((item) => [item.memory_id, ...(item.duplicate_of ? [item.duplicate_of] : [])]),
      ];
      const recordIds = ((JSON.parse(read.body) as { injections?: Array<{ candidates: Array<{ memory_id: string }> }> }).injections ?? [])
        .flatMap((item) => item.candidates.map((candidate) => candidate.memory_id));
      const startBundle = JSON.parse(start.body).initial_injection as Bundle;
      const compactBundle = JSON.parse(compact.body).injection as Bundle;
      // 고른 항목에는 자기 범위의 행이 들어 있고 남의 행이 없다. agent 에 묶인 토큰은 제외 항목과 되읽기에도 남의 행이 없다
      const ownerBound = caller.writes.owner !== null;
      const seen = {
        start: { picked: selected(startBundle), named: ownerBound ? listed(startBundle) : selected(startBundle) },
        compact: { picked: selected(compactBundle), named: ownerBound ? listed(compactBundle) : selected(compactBundle) },
        read: { picked: recordIds, named: ownerBound ? recordIds : [] },
      };
      const { picked, absent } = expected[caller.label]!;
      // 되읽기는 주입과 같은 범위로 걸러 project 없는 자기 기억도 싣는다 (#2085)
      for (const [where, found] of Object.entries(seen)) {
        expect({ caller: caller.label, where, picked: picked.filter((id) => found.picked.includes(id)), absent: absent.filter((id) => found.named.includes(id)) })
          .toEqual({ caller: caller.label, where, picked, absent: [] });
      }
      // agent 에 묶인 토큰의 되읽기는 공유 행에서 주입과 같은 집합, 곧 recall 이 보는 행과 project 없는 자기 행을 본다
      if (ownerBound) {
        const recall = await postJson(port, { query: PROBE_TEXT, type: 'semantic', limit: 50 }, caller.token, headerAgentOf(caller), '/tools/recall');
        const shareIds = rows.map(([id]) => id);
        const ownNoProject = rows.filter(([, , owner, project]) => owner === caller.writes.owner && project === null).map(([id]) => id);
        expect({ caller: caller.label, read: shareIds.filter((id) => recordIds.includes(id)).sort() })
          .toEqual({ caller: caller.label, read: shareIds.filter((id) => recall.body.includes(id) || ownNoProject.includes(id)).sort() });
      }
    }
  }, 120_000);

  it('injects the private rows each token wrote, and no other owner\'s, at session start and pre-compact', async () => {
    const port = await startRealHttpServer();
    // 범위 밖 대조 행: 같은 project 의 다른 owner, owner 없는 project 없는 행, owner 없는 다른 project 행
    const copy = ctx!.db.prepare(`
      INSERT INTO memory_item (id, type, content, importance, privacy_scope, owner_id, project_id, created_at, is_deleted)
      VALUES (?, 'semantic', ?, 0.8, 'private', ?, ?, CURRENT_TIMESTAMP, 0)
    `);
    const copyEmbedding = ctx!.db.prepare(`
      INSERT INTO memory_embedding (memory_id, embedding_provider, projection_type, embedding, dim, model, dimensions, precision, normalized, version, created_by)
      SELECT ?, embedding_provider, projection_type, embedding, dim, model, dimensions, precision, normalized, version, created_by
      FROM memory_embedding WHERE memory_id = 'mem_own_p2'
    `);
    for (const [id, owner, project] of [['mem_ctl_other_owner', 'agent-b', 'proj-a'], ['mem_ctl_no_project', null, null], ['mem_ctl_other_project', null, 'proj-b']] as const) {
      copy.run(id, `${PROBE_TEXT} ${id}`, owner, project);
      copyEmbedding.run(id);
    }
    const controls = ['mem_ctl_other_owner', 'mem_ctl_no_project', 'mem_ctl_other_project'];
    const unbound = { label: 'unbound', token: SECRET_UNBOUND, own: 'mem_own_p', own2: 'mem_own_p2', writes: { owner: null, project: 'proj-a' } };
    for (const caller of [...CALLERS, unbound]) {
      for (const withProject of [true, false]) {
        const tag = `${caller.label.replace('+', '-')}-${withProject ? 'p' : 'n'}`;
        const c = { label: `inject-${tag}`, session: `ses-inject-${tag}`, seq: (() => { let n = 0; return () => ++n; })(), ...(withProject && caller.writes.project ? { project: caller.writes.project } : {}) };
        const start = await postJson(port, agentEvent('SESSION_START', c), caller.token, headerAgentOf(caller as Caller), '/api/v1/agent/sessions');
        const compact = await postJson(port, agentEvent('PRE_COMPACT', c), caller.token, headerAgentOf(caller as Caller), `/api/v1/agent/sessions/${c.session}:pre-compact`);
        const items = (bundle: { items?: Array<{ memory_id: string }> } | null | undefined) => (bundle?.items ?? []).map((item) => item.memory_id);
        const picked = { start: items(JSON.parse(start.body).initial_injection), compact: items(JSON.parse(compact.body).injection) };
        // 묶인 토큰은 project 를 주지 않아도 묶인 project 로 시작한다. 묶이지 않은 호출은 준 project 만 본다
        const expectOwn = withProject || caller.label !== 'unbound';
        for (const [trigger, ids] of Object.entries(picked)) {
          expect({ caller: tag, trigger, own: ids.includes(caller.own2), controls: ids.filter((id) => controls.includes(id)) })
            .toEqual({ caller: tag, trigger, own: expectOwn, controls: [] });
        }
      }
    }
  }, 120_000);

  /**
   * A session of no owner in proj-a, with many private rows of another owner in the same project. Expected: the
   * session's own row is picked, and no row of the other owner is named in the answers, the records read back, or
   * the telemetry of the session.
   */
  async function injectionAmongOtherOwners(port: number, token: string, tag: string): Promise<{ own: boolean; recorded: { read: boolean; telemetry: boolean }; outside: string[] }> {
    const insert = ctx!.db.prepare(`
      INSERT INTO memory_item (id, type, content, importance, privacy_scope, owner_id, project_id, created_at, is_deleted)
      VALUES (?, 'semantic', ?, 1.0, 'private', 'agent-b', 'proj-a', CURRENT_TIMESTAMP, 0)
    `);
    const copyEmbedding = ctx!.db.prepare(`
      INSERT INTO memory_embedding (memory_id, embedding_provider, projection_type, embedding, dim, model, dimensions, precision, normalized, version, created_by)
      SELECT ?, embedding_provider, projection_type, embedding, dim, model, dimensions, precision, normalized, version, created_by
      FROM memory_embedding WHERE memory_id = 'mem_own_p2'
    `);
    for (let i = 0; i < 80; i += 1) {
      const id = `mem_crowd_${String(i).padStart(2, '0')}`;
      if (ctx!.db.prepare(`SELECT 1 FROM memory_item WHERE id = ?`).get(id)) continue;
      insert.run(id, PROBE_TEXT);
      copyEmbedding.run(id);
    }
    const c = { label: `crowd-${tag}`, session: `ses-crowd-${tag}`, seq: (() => { let n = 0; return () => ++n; })(), project: 'proj-a' };
    const start = await postJson(port, agentEvent('SESSION_START', c), token, HEADER_AGENT, '/api/v1/agent/sessions');
    const compact = await postJson(port, agentEvent('PRE_COMPACT', c), token, HEADER_AGENT, `/api/v1/agent/sessions/${c.session}:pre-compact`);
    const read = await postJson(port, {}, token, HEADER_AGENT, `/api/v1/agent/sessions/${c.session}/injections`, 'GET');
    const telemetry = (ctx!.db.prepare(`SELECT extra_data FROM telemetry_events WHERE json_extract(extra_data, '$.session_id') = ?`).all(c.session) as Array<{ extra_data: string }>)
      .map((row) => row.extra_data).join('\n');
    type Bundle = { items?: Array<{ memory_id: string }> } | null | undefined;
    const picked = [JSON.parse(start.body).initial_injection as Bundle, JSON.parse(compact.body).injection as Bundle]
      .map((bundle) => (bundle?.items ?? []).map((item) => item.memory_id));
    const places = { start: start.body, compact: compact.body, read: read.body, telemetry };
    // 되읽기와 telemetry 도 이 세션의 기록을 실어야 빈 결과로 통과하지 않는다
    return {
      own: picked.every((ids) => ids.includes('mem_own_p2')),
      recorded: { read: read.statusCode === 200 && read.body.includes('mem_own_p2'), telemetry: telemetry.includes('mem_own_p2') },
      outside: Object.entries(places).flatMap(([where, text]) => (text.match(/mem_crowd_\d+/g) ?? []).map((id) => `${where} ${id}`)),
    };
  }

  it('injects the own rows of a session of no owner, and none of another owner\'s private rows', async () => {
    const port = await startRealHttpServer();
    expect(await injectionAmongOtherOwners(port, SECRET_PROJECT, 'project')).toEqual({ own: true, recorded: { read: true, telemetry: true }, outside: [] });
    expect(await injectionAmongOtherOwners(port, SECRET_UNBOUND, 'unbound')).toEqual({ own: true, recorded: { read: true, telemetry: true }, outside: [] });
  }, 120_000);

  it('injects the own rows of a project token, and none of another owner\'s private rows, when project scope is off', async () => {
    vi.stubEnv('MEMENTO_PROJECT_SCOPE_ENABLED', 'false');
    vi.resetModules();
    const port = await startRealHttpServer();
    expect(await injectionAmongOtherOwners(port, SECRET_PROJECT, 'scope-off')).toEqual({ own: true, recorded: { read: true, telemetry: true }, outside: [] });
  }, 120_000);

  it('injects the own memories of no project to a token bound to an agent and a project, past its own memories of other projects', async () => {
    const port = await startRealHttpServer();
    const insert = ctx!.db.prepare(`
      INSERT INTO memory_item (id, type, content, importance, privacy_scope, owner_id, project_id, created_at, is_deleted)
      VALUES (?, 'semantic', ?, ?, ?, 'agent-c', ?, CURRENT_TIMESTAMP, 0)
    `);
    const copyEmbedding = ctx!.db.prepare(`
      INSERT INTO memory_embedding (memory_id, embedding_provider, projection_type, embedding, dim, model, dimensions, precision, normalized, version, created_by)
      SELECT ?, embedding_provider, projection_type, embedding, dim, model, dimensions, precision, normalized, version, created_by
      FROM memory_embedding WHERE memory_id = 'mem_own_c2'
    `);
    for (const privacy of ['private', 'public']) {
      for (let i = 0; i < 80; i += 1) {
        const id = `mem_elsewhere_${privacy}_${String(i).padStart(2, '0')}`;
        insert.run(id, PROBE_TEXT, 1.0, privacy, 'proj-elsewhere');
        copyEmbedding.run(id);
      }
      insert.run(`mem_noproject_${privacy}`, `${PROBE_TEXT} own ${privacy} of no project`, 0.8, privacy, null);
      copyEmbedding.run(`mem_noproject_${privacy}`);
    }
    const c = { label: 'noproject', session: 'ses-noproject', seq: (() => { let n = 0; return () => ++n; })(), project: 'proj-c' };
    const start = await postJson(port, agentEvent('SESSION_START', c), SECRET_AGENT_PROJECT, undefined, '/api/v1/agent/sessions');
    const compact = await postJson(port, agentEvent('PRE_COMPACT', c), SECRET_AGENT_PROJECT, undefined, `/api/v1/agent/sessions/${c.session}:pre-compact`);
    type Bundle = { items?: Array<{ memory_id: string }> } | null | undefined;
    const picked = {
      start: ((JSON.parse(start.body).initial_injection as Bundle)?.items ?? []).map((item) => item.memory_id),
      compact: ((JSON.parse(compact.body).injection as Bundle)?.items ?? []).map((item) => item.memory_id),
    };
    for (const [trigger, ids] of Object.entries(picked)) {
      expect({ trigger, own: ['mem_noproject_private', 'mem_noproject_public'].filter((id) => ids.includes(id)), elsewhere: ids.filter((id) => id.startsWith('mem_elsewhere_')) })
        .toEqual({ trigger, own: ['mem_noproject_private', 'mem_noproject_public'], elsewhere: [] });
    }
  }, 120_000);

  it('reads back the injection records of its own session with candidates inside its own scope only', async () => {
    const port = await startRealHttpServer();
    const record = ctx!.db.prepare(`
      INSERT INTO telemetry_events (id, event_type, request_id, owner_id, latency_ms, outcome, error_code, extra_data, created_at)
      VALUES (?, 'agent.injection.completed', ?, NULL, 1, 'success', NULL, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    `);
    // 같은 세션의 기록은 읽는 토큰과 범위가 다른 토큰이 썼을 수 있다
    const recorded = (caller: Caller) => ['mem_out_0', 'mem_cross_0', 'mem_own_a', 'mem_own_p', 'mem_own_c'].filter((id) => id !== caller.own);
    for (const caller of CALLERS) {
      const session = `ses-read-${caller.label.replace('+', '-')}`;
      insertSession(ctx!.db, session, caller.writes.owner, caller.writes.project ?? null);
      const exclusions = [...recorded(caller), caller.own].map((memory_id) => ({ memory_id, reason: 'privacy_scope_mismatch', score: 0, token_estimate: 9 }));
      const selected = [...recorded(caller), caller.own].map((memory_id) => ({ memory_id, score: 1, token_estimate: 9, selection_reason: 'selected_by_score' }));
      record.run(`evt-read-${session}`, `agent-injection:inj-${session}`, JSON.stringify({ injection_id: `inj-${session}`, session_id: session, trigger: 'session_start', selected, exclusions }));
      const read = await postJson(port, {}, caller.token, headerAgentOf(caller), `/api/v1/agent/sessions/${session}/injections`, 'GET');
      const ids = (JSON.parse(read.body).injections as Array<{ candidates: Array<{ memory_id: string }> }>).flatMap((item) => item.candidates.map((c) => c.memory_id));
      expect({ caller: caller.label, status: read.statusCode, ids }).toEqual({ caller: caller.label, status: 200, ids: [caller.own, caller.own] });
    }
  }, 60_000);

  it('reads back the injection records a session injection could pick for the token (#2085)', async () => {
    const port = await startRealHttpServer();
    const insert = ctx!.db.prepare(`
      INSERT INTO memory_item (id, type, content, importance, privacy_scope, owner_id, project_id, created_at, is_deleted)
      VALUES (?, 'semantic', ?, 0.8, ?, ?, ?, CURRENT_TIMESTAMP, ?)
    `);
    const rows = [
      ['mem_rb_noproject', 'private', 'agent-c', null, 0],
      ['mem_rb_noproject_empty', 'private', 'agent-c', '', 0],
      ['mem_rb_noproject_team', 'team', 'agent-c', null, 0],
      ['mem_rb_noproject_gone', 'private', 'agent-c', null, 1],
      ['mem_rb_c_elsewhere', 'public', 'agent-c', 'proj-z', 0],
      ['mem_rb_a_elsewhere', 'public', 'agent-a', 'proj-z', 0],
      ['mem_rb_z_noproject', 'public', 'agent-z', null, 0],
      ['mem_rb_shared', 'public', 'agent-z', 'proj-a', 0],
      ['mem_rb_z1', 'private', 'agent-z', 'proj-a', 0],
      ['mem_rb_noowner', 'private', null, 'proj-a', 0],
      ['mem_rb_noowner_empty', 'private', '', 'proj-a', 0],
    ] as const;
    for (const [id, privacy, owner, project, gone] of rows) insert.run(id, `readback ${id}`, privacy, owner, project, gone);
    const record = ctx!.db.prepare(`
      INSERT INTO telemetry_events (id, event_type, request_id, owner_id, latency_ms, outcome, error_code, extra_data, created_at)
      VALUES (?, 'agent.injection.completed', ?, NULL, 1, 'success', NULL, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    `);
    const shown: Record<string, string[]> = {
      agent: ['mem_own_a', 'mem_rb_a_elsewhere'],
      project: ['mem_own_p', 'mem_rb_noowner', 'mem_rb_noowner_empty', 'mem_rb_shared'],
      'agent+project': ['mem_own_c', 'mem_rb_noproject', 'mem_rb_noproject_empty'],
    };
    for (const caller of CALLERS) {
      const session = `ses-rb-${caller.label.replace('+', '-')}`;
      insertSession(ctx!.db, session, caller.writes.owner, caller.writes.project ?? null);
      const ids = [caller.own, ...rows.map(([id]) => id)];
      const selected = ids.map((memory_id) => ({ memory_id, score: 1, token_estimate: 9, selection_reason: 'selected_by_score' }));
      const exclusions = ids.map((memory_id) => ({ memory_id, reason: 'scope_mismatch', score: 0, token_estimate: 9 }));
      record.run(`evt-rb-${session}`, `agent-injection:inj-${session}`, JSON.stringify({ injection_id: `inj-${session}`, session_id: session, trigger: 'session_start', selected, exclusions }));
      const read = await postJson(port, {}, caller.token, headerAgentOf(caller), `/api/v1/agent/sessions/${session}/injections`, 'GET');
      const candidates = (JSON.parse(read.body).injections as Array<{ candidates: Array<{ memory_id: string; decision: string }> }>).flatMap((item) => item.candidates);
      const of = (decision: string) => candidates.filter((c) => c.decision === decision).map((c) => c.memory_id).sort();
      expect({ caller: caller.label, status: read.statusCode, selected: of('selected'), excluded: of('excluded') })
        .toEqual({ caller: caller.label, status: 200, selected: shown[caller.label], excluded: shown[caller.label] });
    }
  }, 60_000);

  it('calls every tool the server registers with every kind of bound token', async () => {
    const port = await startRealHttpServer();
    const tables = scopedTables(ctx!.db);
    expect(tables).toEqual(expect.arrayContaining(['memory_item', 'memory_relation', 'telemetry_events', 'feedback_event']));
    const problems: string[] = [];
    let writeScope: WriteScope = CALLERS[0]!.writes;
    let where = '';
    // 부를 때마다 DB 를 전후로 읽어 범위 밖 행이 생기거나 바뀌거나 지워졌는지 본다
    const call = async (token: string, name: string, args: Record<string, unknown>) => {
      const before = snapshot(ctx!.db, tables);
      const response = await postJson(port, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, token, writeScope.owner === null ? HEADER_AGENT : undefined);
      for (const found of writesOutsideScope(ctx!.db, before, snapshot(ctx!.db, tables), writeScope)) problems.push(`${where}: wrote ${found}`);
      return response;
    };

    const list = rpcPayload((await postJson(port, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, SECRET_UNBOUND)).body) as {
      result: { tools: Array<{ name: string }> };
    };
    const registered = list.result.tools.map((tool) => tool.name).sort();
    expect(registered.length).toBeGreaterThan(4);
    expect(Object.keys(CALLS).sort()).toEqual(registered);
    const order = [...registered].sort((a, b) => (CALLS[a]!.order ?? 1) - (CALLS[b]!.order ?? 1));

    const reachedOwnByVector = new Set<string>();
    for (const caller of CALLERS) {
      writeScope = caller.writes;
      for (const name of order) {
        const plan = CALLS[name]!;
        let anySuccess = false;
        for (const [index, makeArgs] of plan.args.entries()) {
          const missingArgs = makeArgs({ own: caller.own, own2: caller.own2, ...MISSING_IDS });
          const namesOutOfScopeIds =
            JSON.stringify(makeArgs({ own: caller.own, own2: caller.own2, ...OUT_OF_SCOPE_IDS[0]! })) !== JSON.stringify(missingArgs);
          for (const outIds of namesOutOfScopeIds ? OUT_OF_SCOPE_IDS : OUT_OF_SCOPE_IDS.slice(0, 1)) {
            const args = makeArgs({ own: caller.own, own2: caller.own2, ...outIds });
            where = `${caller.label} ${name}#${index} ${JSON.stringify(args)}`;
            const response = await call(caller.token, name, args);
            const rpc = rpcPayload(response.body);
            anySuccess ||= succeeded(rpc);
            if (VECTOR_READS.has(name) && response.body.includes(caller.own2)) reachedOwnByVector.add(`${caller.label} ${name}`);
            if (plan.refused && !response.body.includes('not available to agent- or project-bound API tokens')) {
              problems.push(`${where}: not refused`);
            }
            // 보낸 값이 오류 문구나 에코로 되돌아오는 것은 누출이 아니다
            const sent = Object.values(args).flat().filter((v): v is string => typeof v === 'string');
            const body = sent.reduce((text, value) => text.replaceAll(value, ''), response.body);
            for (const text of OUT_OF_SCOPE_TEXT) {
              if (body.includes(text)) problems.push(`${where}: text ${text}`);
            }
            for (const id of idsOutsideScope(ctx!.db, { result: toolBody(rpc), error: rpc.error }, caller.writes, sent)) problems.push(`${where}: id ${id}`);
            const sentNumbers = new Set(Object.values(args).flat().filter((v): v is number => typeof v === 'number'));
            for (const found of largeNumbers({ result: toolBody(rpc), error: rpc.error }, sentNumbers)) problems.push(`${where}: number ${found}`);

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
    // 벡터 경로가 실제로 돌았는지: 같은 벡터를 가진 자기 기억은 찾고, 범위 밖 행은 위에서 표식으로 걸린다
    expect([...reachedOwnByVector].sort()).toEqual(CALLERS.flatMap((c) => [...VECTOR_READS].map((n) => `${c.label} ${n}`)).sort());

    expect(ctx!.db.prepare(`SELECT memory_id FROM anchor WHERE agent_id = 'agent-b' AND slot = 'A'`).get()).toEqual({ memory_id: 'mem_out_0' });
    const live = ctx!.db.prepare(
      `SELECT COUNT(*) AS c FROM memory_item WHERE (id LIKE 'mem_out_%' OR id LIKE 'mem_cross_%') AND COALESCE(is_deleted, 0) = 0`,
    );
    expect(live.get()).toEqual({ c: OTHER_COUNT + CROSS_COUNT });
    expect(ctx!.db.prepare(`SELECT COUNT(*) AS c FROM memory_relation WHERE id IN (5, 6)`).get()).toEqual({ c: 2 });
    // 쓰기 검사가 모두 거부돼서 통과한 것이 아니다: 묶인 토큰마다 자기 범위에 새 기억을 만들었다
    const probes = ctx!.db.prepare(`SELECT DISTINCT owner_id, project_id FROM memory_item WHERE content = ? ORDER BY owner_id, project_id`).all(PROBE_TEXT);
    expect(probes).toEqual(
      expect.arrayContaining(CALLERS.map((c) => expect.objectContaining({ owner_id: c.writes.owner, project_id: c.writes.project ?? null }))),
    );
  }, 180_000);
});
