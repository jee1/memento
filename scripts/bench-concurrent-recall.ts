#!/usr/bin/env node
/**
 * 여러 세션의 recall 이 한꺼번에 몰릴 때의 지연, 실패, 처리량을 잰다.
 * 임시 폴더에 지어낸 기억으로 DB 를 만들고, 칸(회차 x 동시 수 x 질문 구성)마다 DB 새 사본과 새 HTTP 서버를 띄운다.
 * 서버에는 새로 만든 env 만 넘긴다. 홈은 임시 폴더라 ~/.memento 를 쓰지 않고, LLM 과 기각 게이트는 끈다.
 * 접속 대상은 이 스크립트가 띄운 서버뿐이며 URL 옵션은 없다.
 *
 *   npm run build
 *   npx tsx scripts/bench-concurrent-recall.ts [--count 18000] [--levels 1,4,8,16] [--requests 128]
 *     [--rounds 5] [--mixed-queries 16] [--seed 42] [--timeout-ms 30000]
 *     [--db <임시 폴더 안 seed DB, 없으면 만들고 남긴다>] [--out <json>] [--cpu-prof-dir <dir>]
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { cpus, homedir, loadavg, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { isMain, parseArgs } from './lib/cli.js';
import { buildWorkload, generateQueries } from './lib/concurrent-recall-corpus.js';
import {
  assertSafePort,
  assertTempDbPath,
  classifyRecallResponse,
  rotatedOrder,
  summarize,
  type CellSummary,
  type RequestRecord,
} from './lib/concurrent-recall-stats.js';
import { intOption } from './lib/int-option.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = join(ROOT, 'packages/memento-server/dist/server/http-server.js');
const SEEDER = join(ROOT, 'scripts/lib/concurrent-recall-seed.ts');
const WARMUP_REQUESTS = 16;
/** Linux 의 USER_HZ. /proc/<pid>/stat 의 CPU 시간 단위다. */
const CLOCK_TICKS = 100;

type Mode = 'distinct' | 'mixed';

interface Cell extends CellSummary {
  round: number;
  level: number;
  mode: Mode;
  /** 측정 시작 시각(epoch ms). 밖의 부하 기록과 맞춰 본다. */
  startedAt: number;
  wallMs: number;
  /** 잰 구간의 서버 CPU 초 / 경과 초. /proc 이 없으면 null */
  serverCores: number | null;
  /** 부하를 만드는 이 프로세스의 CPU 초 / 경과 초 */
  clientCores: number;
  load: [before: number, after: number];
  records: RequestRecord[];
}

const children = new Set<ChildProcess>();

/** 셸의 키, DB_PATH, MEMENTO_* 가 새지 않도록 process.env 를 펼치지 않는다. */
function isolatedEnv(home: string, extra: Record<string, string>): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    // 자식의 임시 폴더 검사가 부모와 같은 tmpdir() 를 보게 한다.
    ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
    HOME: home,
    MEMENTO_CONFIG_DIR: home,
    NODE_ENV: 'production',
    LOG_LEVEL: 'warn',
    // 닫힌 포트를 가리키는 ollama: 로컬에 떠 있는 LLM 이나 밖의 제공자를 부르지 않는다.
    LLM_PROVIDER: 'ollama',
    OLLAMA_BASE_URL: 'http://127.0.0.1:9',
    SEARCH_REJECTION_GATE: 'off',
    BATCH_SCHEDULER_ENABLED: 'false',
    ...extra,
  };
}

function spawnChild(args: string[], cwd: string, env: NodeJS.ProcessEnv): ChildProcess {
  const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'ignore', 'inherit'] });
  children.add(child);
  child.once('exit', () => children.delete(child));
  return child;
}

const hasExited = (child: ChildProcess): boolean => child.exitCode !== null || child.signalCode !== null;

async function seed(dbPath: string, home: string, count: number, seedValue: number): Promise<void> {
  const child = spawnChild(
    [...process.execArgv, SEEDER, dbPath, String(count), String(seedValue)],
    home,
    isolatedEnv(home, { DB_PATH: dbPath }),
  );
  const [code] = await once(child, 'exit');
  if (code !== 0) throw new Error(`시드 실패 (exit ${code})`);
}

/** 재사용한 DB 는 --count 와 다를 수 있어 실제 값을 읽는다. 벡터가 빠진 DB 는 재지 않는다. */
function describeCorpus(dbPath: string): { count: number; meanChars: number } {
  const db = new Database(dbPath, { readonly: true });
  try {
    const { count, meanChars } = db
      .prepare('SELECT COUNT(*) AS count, ROUND(AVG(LENGTH(content))) AS meanChars FROM memory_item')
      .get() as { count: number; meanChars: number };
    const { embedded } = db.prepare('SELECT COUNT(*) AS embedded FROM memory_embedding').get() as { embedded: number };
    if (embedded !== count) throw new Error(`임베딩 수가 기억 수와 다릅니다: ${embedded}/${count}`);
    return { count, meanChars };
  } finally {
    db.close();
  }
}

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as { port: number };
  probe.close();
  await once(probe, 'close');
  return port;
}

async function startServer(dir: string, port: number, token: string, nodeArgs: string[]) {
  const child = spawnChild(
    [...nodeArgs, SERVER],
    dir,
    isolatedEnv(dir, {
      DB_PATH: join(dir, 'memory.db'),
      MCP_SERVER_PORT: String(port),
      MEMENTO_HTTP_BIND_HOST: '127.0.0.1',
      MEMENTO_HTTP_RATE_LIMIT_DISABLED: '1',
      MEMENTO_API_TOKENS: JSON.stringify([{ id: 'bench', secret: token, scopes: ['tools:invoke'] }]),
    }),
  );
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (hasExited(child)) throw new Error(`서버가 시작 중에 끝났습니다 (exit ${child.exitCode ?? child.signalCode})`);
    if (await fetch(`${url}/health`).then((r) => r.ok, () => false)) return { child, url };
    await new Promise((done) => setTimeout(done, 200));
  }
  throw new Error('서버가 120초 안에 준비되지 않았습니다');
}

async function stopServer(child: ChildProcess): Promise<void> {
  if (hasExited(child)) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  const force = setTimeout(() => child.kill('SIGKILL'), 15_000);
  await exited;
  clearTimeout(force);
}

/** MCP 세션 하나. initialize 를 마친 뒤 recall 만 보낸다. */
async function openSession(url: string, token: string, timeoutMs: number) {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  const post = (body: object) =>
    fetch(`${url}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', ...body }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  const init = await post({
    id: 0,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bench', version: '1' } },
  });
  await init.text();
  const sessionId = init.headers.get('mcp-session-id');
  if (!init.ok || !sessionId) throw new Error(`initialize 실패: HTTP ${init.status}`);
  headers['mcp-session-id'] = sessionId;

  return async (query: string): Promise<RequestRecord> => {
    const startMs = performance.now();
    let failure: RequestRecord['failure'];
    try {
      const response = await post({
        id: 1,
        method: 'tools/call',
        params: {
          name: 'recall',
          arguments: { query, memory_types: ['episodic', 'semantic', 'procedural'], limit: 10 },
        },
      });
      failure = classifyRecallResponse(response.status, await response.text());
    } catch (error) {
      failure = (error as Error).name === 'TimeoutError' ? 'timeout' : 'network';
    }
    return { query, startMs, endMs: performance.now(), ...(failure ? { failure } : {}) };
  };
}

type Recall = Awaited<ReturnType<typeof openSession>>;

/** 세션마다 한 번에 하나씩, 남은 질문을 차례로 가져간다. */
async function drive(sessions: Recall[], workload: readonly string[]): Promise<RequestRecord[]> {
  const records: RequestRecord[] = [];
  let next = 0;
  await Promise.all(
    sessions.map(async (recall) => {
      while (next < workload.length) records.push(await recall(workload[next++]!));
    }),
  );
  return records;
}

function cpuSeconds(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // 실행 파일 이름에 공백이 있을 수 있어 마지막 ')' 뒤부터 나눈다.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return (Number(fields[11]) + Number(fields[12])) / CLOCK_TICKS;
  } catch {
    return null;
  }
}

async function measure(sessions: Recall[], workload: readonly string[], pid: number) {
  const loadBefore = loadavg()[0]!;
  const serverBefore = cpuSeconds(pid);
  const clientBefore = process.cpuUsage();
  const startedAt = Date.now();
  const started = performance.now();
  const records = await drive(sessions, workload);
  const wallMs = performance.now() - started;
  const client = process.cpuUsage(clientBefore);
  const serverAfter = cpuSeconds(pid);
  return {
    startedAt,
    records,
    wallMs,
    serverCores:
      serverBefore === null || serverAfter === null ? null : (serverAfter - serverBefore) / (wallMs / 1000),
    clientCores: (client.user + client.system) / 1000 / wallMs,
    load: [loadBefore, loadavg()[0]!] as Cell['load'],
  };
}

const mean = (values: number[]): number => values.reduce((a, b) => a + b, 0) / values.length;
const range = (values: number[]): string => `${Math.min(...values).toFixed(0)}~${Math.max(...values).toFixed(0)}`;

/** 백분위는 회차를 합쳐 구하고, 겹침은 회차 안에서만 센다(회차끼리는 동시에 돌지 않았다). */
function toRow(own: Cell[], mode: Mode, level: number): string {
  const pooled = summarize(
    own.flatMap((c) => c.records),
    own.reduce((sum, c) => sum + c.wallMs, 0),
  );
  const columns = [
    mode,
    level,
    pooled.requests,
    pooled.failures,
    `${pooled.p50Ms.toFixed(0)} (${range(own.map((c) => c.p50Ms))})`,
    `${pooled.p95Ms.toFixed(0)} (${range(own.map((c) => c.p95Ms))})`,
    pooled.perSecond.toFixed(1),
    `${mean(own.map((c) => c.overlapMean)).toFixed(2)} / ${Math.max(...own.map((c) => c.overlapMax))}`,
    mean(own.map((c) => c.serverCores ?? NaN)).toFixed(1),
    mean(own.map((c) => c.clientCores)).toFixed(2),
  ];
  return `| ${columns.join(' | ')} |`;
}

function toTable(cells: Cell[], levels: readonly number[]): string {
  const rows = (['distinct', 'mixed'] as const).flatMap((mode) =>
    levels.map((level) => toRow(cells.filter((c) => c.mode === mode && c.level === level), mode, level)),
  );
  return [
    '| 질문 | 동시 | 요청 | 실패 | p50 ms (회차 범위) | p95 ms (회차 범위) | 초당 | 겹친 같은 질문 평균/최대 | 서버 CPU 코어 | 부하기 CPU 코어 |',
    '|---|---|---|---|---|---|---|---|---|---|',
    ...rows,
  ].join('\n');
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      count: { type: 'string', default: '18000' },
      levels: { type: 'string', default: '1,4,8,16' },
      requests: { type: 'string', default: '128' },
      rounds: { type: 'string', default: '5' },
      'mixed-queries': { type: 'string', default: '16' },
      seed: { type: 'string', default: '42' },
      'timeout-ms': { type: 'string', default: '30000' },
      db: { type: 'string' },
      out: { type: 'string' },
      'cpu-prof-dir': { type: 'string' },
    },
  });
  const option = (name: string) => values[name] as string | undefined;
  const int = (name: string, min = 1) => intOption(name, option(name), min)!;
  const count = int('count');
  const requests = int('requests');
  const rounds = int('rounds');
  const mixedQueries = int('mixed-queries');
  const seedValue = int('seed', 0);
  const timeoutMs = int('timeout-ms');
  const levels = option('levels')!
    .split(',')
    .map((level) => intOption('levels', level, 1)!);
  const givenDb = option('db') === undefined ? undefined : assertTempDbPath(option('db')!, homedir());
  if (!existsSync(SERVER)) throw new Error('빌드가 없습니다. npm run build 를 먼저 실행하세요');
  // 다 잰 뒤에야 못 쓰는 것을 알지 않게 먼저 연다. 'a' 라 있던 내용은 그대로고 폴더는 만들지 않는다.
  if (option('out') !== undefined) closeSync(openSync(option('out')!, 'a'));

  const work = mkdtempSync(join(tmpdir(), 'memento-concurrent-recall-'));
  const cleanup = () => {
    for (const child of children) child.kill('SIGKILL');
    rmSync(work, { recursive: true, force: true });
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.once(signal, () => {
      cleanup();
      process.exit(1);
    });
  }

  try {
    const seedDb = givenDb ?? join(work, 'seed.db');
    if (!existsSync(seedDb)) await seed(seedDb, work, count, seedValue);
    const corpus = describeCorpus(seedDb);
    process.stderr.write(`[corpus] ${JSON.stringify(corpus)}\n`);

    // 측정 질문과 데우기 질문은 겹치지 않는다.
    const distinct = Math.max(requests, mixedQueries);
    const queries = generateQueries(distinct + WARMUP_REQUESTS, seedValue);
    const warmup = queries.slice(distinct);
    const workloads: Record<Mode, string[]> = {
      distinct: queries.slice(0, requests),
      mixed: buildWorkload(queries.slice(0, mixedQueries), requests, seedValue),
    };
    const profileDir = option('cpu-prof-dir');
    const nodeArgs = profileDir === undefined ? [] : ['--cpu-prof', `--cpu-prof-dir=${resolve(profileDir)}`];

    const cells: Cell[] = [];
    for (let round = 0; round < rounds; round++) {
      for (const level of rotatedOrder(levels, round)) {
        // 항목이 둘이면 rotatedOrder 는 순서가 그대로라 홀짝 회차로 따로 바꾼다.
        const modes: Mode[] = round % 2 === 0 ? ['distinct', 'mixed'] : ['mixed', 'distinct'];
        for (const mode of modes) {
          const dir = join(work, 'cell');
          mkdirSync(dir);
          copyFileSync(seedDb, join(dir, 'memory.db'));
          // 포트는 고르게 두지 않는다. 이미 떠 있는 서버에 붙으면 다른 DB 를 재게 된다.
          const port = await freePort();
          assertSafePort(port);
          const token = randomBytes(32).toString('hex');
          const { child, url } = await startServer(dir, port, token, nodeArgs);
          const sessions = await Promise.all(Array.from({ length: level }, () => openSession(url, token, timeoutMs)));
          const warmed = await drive(sessions, warmup);
          const measured = await measure(sessions, workloads[mode], child.pid!);
          await stopServer(child);
          rmSync(dir, { recursive: true, force: true });

          const cell: Cell = { round, level, mode, ...summarize(measured.records, measured.wallMs), ...measured };
          cells.push(cell);
          process.stderr.write(
            `[cell] round=${round} level=${level} ${mode} p50=${cell.p50Ms.toFixed(0)} p95=${cell.p95Ms.toFixed(0)} ` +
              `perSec=${cell.perSecond.toFixed(1)} fail=${cell.failures} warmupFail=${warmed.filter((r) => r.failure).length} ` +
              `cores=${cell.serverCores?.toFixed(1)} load=${cell.load.map((l) => l.toFixed(1)).join('>')}\n`,
          );
        }
      }
    }

    if (option('out') !== undefined) {
      const meta = { ...corpus, requests, rounds, seed: seedValue, timeoutMs, levels, node: process.version, cpus: cpus().length };
      writeFileSync(option('out')!, JSON.stringify({ meta, cells }));
    }
    console.log(toTable(cells, levels));
  } finally {
    cleanup();
  }
}

if (isMain(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
