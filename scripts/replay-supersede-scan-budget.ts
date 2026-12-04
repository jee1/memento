/**
 * #1957: 대체 후보 스캔의 24시간 비용 상한을 운영 DB 사본의 실제 쌍 도착 시각으로 재생한다. LLM 은 부르지 않는다.
 *
 * 사본에 가짜 판정기로 스캔을 끝까지 돌려 7일 창의 쌍을 모두 후보 표에 채운 뒤(쌍은 실제, 판정은 합성),
 * 쌍이 새 기억이 생긴 시각에 도착한다고 보고 한 시간마다 두 방식을 같은 도착으로 돌린다.
 * 새 방식은 운영과 같은 `planSupersedeScanBudget` 를 쓰고, 옛 방식은 하루 한 번 `--old-pairs` 쌍이다.
 * 쌍당 토큰은 사본의 운영 사용량 기록 평균이다. 판정은 최신 기억 쌍부터이고 7일이 지난 쌍은 판정 없이 창을 나간다.
 *
 * `--forward` 는 과거 재생 대신 지금부터 `--days` 일을 투영한다. 시작 대기열은 지금 7일 창의 미판정 쌍이고,
 * 이후 도착은 지난 7일의 도착 시각을 7일씩 밀어 되풀이한다(지출 기록은 비어 있다고 본다).
 *
 * Usage: npx tsx scripts/replay-supersede-scan-budget.ts --db <copy.db> [--days 14] [--budget 0.25] [--per-run 45] [--old-pairs 20] [--lookback-days 7] [--forward]
 */
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import Database from 'better-sqlite3';
import { parse as parseDotEnv } from 'dotenv';

const { values: args } = parseArgs({
  options: {
    db: { type: 'string' },
    days: { type: 'string', default: '14' },
    budget: { type: 'string', default: '0.25' },
    'per-run': { type: 'string', default: '45' },
    'old-pairs': { type: 'string', default: '20' },
    'lookback-days': { type: 'string', default: '7' },
    forward: { type: 'boolean', default: false },
  },
});
if (!args.db) throw new Error('--db <copy.db> is required');
const dbPath = realpathSync(resolve(args.db));
const dotEnvDbPath = (dir: string) => {
  try {
    return parseDotEnv(readFileSync(join(dir, '.env'), 'utf8')).DB_PATH;
  } catch {
    return undefined;
  }
};
const target = statSync(dbPath);
for (const live of [
  join(homedir(), '.memento/data/memory.db'),
  join(homedir(), '.memento/memory.db'),
  process.env.DB_PATH,
  dotEnvDbPath(process.cwd()),
  dotEnvDbPath(join(dirname(fileURLToPath(import.meta.url)), '..')),
]) {
  if (!live) continue;
  const stat = statSync(live.replace(/^~(?=$|\/)/, homedir()), { throwIfNoEntry: false });
  if (stat && stat.dev === target.dev && stat.ino === target.ino) {
    throw new Error(`Refusing to run against the live database ${live}; pass a copy`);
  }
}

const DAYS = Number(args.days);
const LOOKBACK_DAYS = Number(args['lookback-days']);
const BUDGET_USD = Number(args.budget);
const PER_RUN = Number(args['per-run']);
const OLD_PAIRS = Number(args['old-pairs']);
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const MODEL = 'claude-haiku-5-5';

process.env.NODE_ENV = 'test';
process.env.DB_PATH = dbPath;
process.env.BATCH_SCHEDULER_ENABLED = 'false';
process.env.EMBEDDING_PROVIDER = 'minilm';
const { initializeDatabase } = await import('../packages/memento-core/src/infrastructure/database/sqlite/init.js');
const { SupersedeCandidateService } = await import('../packages/memento-core/src/domains/memory/supersede/supersede-candidate-service.js');
const { planSupersedeScanBudget } = await import('../packages/memento-core/src/domains/memory/supersede/supersede-scan-budget.js');

const db = await initializeDatabase(dbPath);
const port = {
  provider: 'ollama' as const,
  complete: async () => ({
    content: JSON.stringify({ verdict: 'compatible', rationale: 'issue-1957 replay', evidence_quote: null }),
    usage: { promptTokens: 0, completionTokens: 0 },
  }),
};
await new SupersedeCandidateService({ db, port, model: 'issue-1957-replay' }).scan({
  runId: 'replay-1957',
  lookbackDays: DAYS,
  maxPairs: 1_000_000,
});

const now = Date.now();
const pairRows = (
  db
    .prepare(
      `SELECT n.created_at AS at, c.model AS model FROM memory_supersede_candidate c JOIN memory_item n ON n.id = c.new_memory_id
       WHERE n.created_at >= ? ORDER BY n.created_at`,
    )
    .all(new Date(now - DAYS * DAY_MS).toISOString()) as Array<{ at: string; model: string }>
).map(row => ({ at: Date.parse(row.at), unjudged: row.model === 'issue-1957-replay' }));
const windowStart = now - LOOKBACK_DAYS * DAY_MS;
const start = args.forward ? now : now - DAYS * DAY_MS;
const end = start + DAYS * DAY_MS;
const lastWeek = pairRows.filter(row => row.at >= windowStart);
const arrivals = args.forward
  ? [
      ...lastWeek.filter(row => row.unjudged).map(row => row.at),
      ...Array.from({ length: Math.ceil(DAYS / LOOKBACK_DAYS) }, (_, k) => lastWeek.map(row => row.at + (k + 1) * LOOKBACK_DAYS * DAY_MS)).flat(),
    ].sort((a, b) => a - b)
  : pairRows.map(row => row.at);
const measured = db
  .prepare(
    `SELECT AVG(input_tokens) AS input, AVG(output_tokens) AS output, COUNT(*) AS n FROM llm_usage_attempt
     WHERE feature = 'supersede_judge' AND model = ? AND outcome = 'success' AND usage_unknown = 0`,
  )
  .get(MODEL) as { input: number | null; output: number | null; n: number };
const tokens = { input: Math.round(measured.input ?? 2600), output: Math.round(measured.output ?? 550) };
db.close();

interface DayRow {
  day: string;
  arrived: number;
  judged: number;
  usd: number;
  queue: number;
  expired: number;
}

function simulate(policy: 'budget' | 'old'): DayRow[] {
  const sim = new Database(':memory:');
  sim.exec(`
    CREATE TABLE llm_usage_attempt (feature TEXT, model TEXT, outcome TEXT, input_tokens INTEGER, output_tokens INTEGER, usage_unknown INTEGER, created_at TEXT);
    CREATE TABLE memory_supersede_candidate (model TEXT, created_at TEXT);
  `);
  const addAttempt = sim.prepare(`INSERT INTO llm_usage_attempt VALUES ('supersede_judge', ?, 'success', ?, ?, 0, ?)`);
  const addCandidate = sim.prepare('INSERT INTO memory_supersede_candidate VALUES (?, ?)');
  const rows = new Map<string, DayRow>();
  const queue: number[] = [];
  let next = 0;
  for (let t = start; t < end; t += HOUR_MS) {
    const day = new Date(t).toISOString().slice(0, 10);
    const row = rows.get(day) ?? { day, arrived: 0, judged: 0, usd: 0, queue: 0, expired: 0 };
    rows.set(day, row);
    while (next < arrivals.length && arrivals[next]! <= t + HOUR_MS) {
      queue.push(arrivals[next]!);
      row.arrived += 1;
      next += 1;
    }
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      if (t - queue[i]! > LOOKBACK_DAYS * DAY_MS) {
        queue.splice(i, 1);
        row.expired += 1;
      }
    }
    const now = new Date(t + HOUR_MS);
    const oldDue = policy === 'old' && now.getUTCHours() === 0;
    const maxPairs =
      policy === 'budget'
        ? planSupersedeScanBudget(sim, { model: MODEL, budgetUsd: BUDGET_USD, dailyPairs: OLD_PAIRS, pairsPerRun: PER_RUN, now }).maxPairs
        : oldDue
          ? OLD_PAIRS
          : 0;
    queue.sort((a, b) => a - b);
    for (let i = 0; i < maxPairs && queue.length > 0; i += 1) {
      queue.pop();
      addAttempt.run(MODEL, tokens.input, tokens.output, now.toISOString());
      addCandidate.run(MODEL, now.toISOString());
      row.judged += 1;
      row.usd += (tokens.input * 0.1 + tokens.output * 0.5) / 1_000_000;
    }
    row.queue = queue.length;
  }
  sim.close();
  return [...rows.values()];
}

const budget = simulate('budget');
const old = simulate('old');
const sum = (rows: DayRow[], key: 'judged' | 'usd' | 'expired') => rows.reduce((total, row) => total + row[key], 0);
process.stdout.write(`# ${args.forward ? '투영' : '재생'} ${DAYS}일, 쌍 ${arrivals.length}, 쌍당 토큰 입력 ${tokens.input} 출력 ${tokens.output}(표본 ${measured.n}), 상한 ${BUDGET_USD}달러, 실행당 ${PER_RUN}쌍\n`);
process.stdout.write('| 날짜 | 새 쌍 | 새 방식 판정 | 새 방식 달러 | 새 방식 대기 | 옛 방식 판정 | 옛 방식 대기 |\n|---|---|---|---|---|---|---|\n');
budget.forEach((row, index) => {
  const o = old[index]!;
  process.stdout.write(`| ${row.day} | ${row.arrived} | ${row.judged} | ${row.usd.toFixed(3)} | ${row.queue} | ${o.judged} | ${o.queue} |\n`);
});
process.stdout.write(
  `\n합계 새 방식 판정 ${sum(budget, 'judged')} 달러 ${sum(budget, 'usd').toFixed(2)} 판정 없이 창을 나간 쌍 ${sum(budget, 'expired')}\n` +
    `합계 옛 방식 판정 ${sum(old, 'judged')} 달러 ${sum(old, 'usd').toFixed(2)} 판정 없이 창을 나간 쌍 ${sum(old, 'expired')}\n`,
);
