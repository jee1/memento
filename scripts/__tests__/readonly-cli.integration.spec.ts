/**
 * #1874 — 조회만 하는 CLI 는 대상 DB 를 고치지 않는다.
 * 실제 진입점을 하위 프로세스로 돌린다. 낡은 DB 가 없으면 마이그레이션을 돌리는 코드도 통과하므로 반드시 함께 본다.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const repoRoot = resolve(import.meta.dirname, '..', '..');
const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
const initJs = join(repoRoot, 'packages/memento-core/dist/infrastructure/database/sqlite/init.js');
const root = mkdtempSync(join(tmpdir(), 'memento-readonly-cli-'));
const template = join(root, 'template.db');

const COMMANDS: ReadonlyArray<readonly [string, ...string[]]> = [
  ['packages/memento-server/src/telemetry-cli.ts'],
  ['packages/memento-server/src/scripts/reindex-embeddings.ts', '--dry-run'],
  ['scripts/forgetting-events-query.ts'],
  ['scripts/memory-link-report.ts'],
  ['scripts/memory-export.ts', '--output', 'export.jsonl', '--include-relations'],
  ['scripts/debug-embeddings.js'],
  ['scripts/export-search-quality-benchmark.ts', '--dry-run'],
  ['packages/memento-server/src/scripts/check-and-fix-trigger.ts'],
  ['scripts/quality-thresholds.ts', 'list'],
  ['scripts/quality-report.ts', '--skip-measure'],
  ['packages/memento-server/src/scripts/db-residue-cleanup.ts', 'report'],
  ['packages/memento-server/src/scripts/db-residue-cleanup.ts', 'cleanup-embeddings'],
  ['scripts/generate-ground-truth.ts', '--strategy', 'search', '--queries', 'zebra'],
  ['scripts/generate-search-quality-candidates.ts', '--benchmark-dir', 'bench'],
];

function env(dir: string, dbPath: string): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'test',
    HOME: dir,
    DB_PATH: dbPath,
    EMBEDDING_PROVIDER: 'tfidf',
  };
  delete result.MEMENTO_CONFIG_DIR;
  return result;
}

function run([file, ...args]: readonly string[], dir: string, dbPath: string) {
  const child = spawnSync(process.execPath, ['--import', tsx, join(repoRoot, file!), ...args], {
    cwd: dir,
    env: env(dir, dbPath),
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { status: child.status, output: `${child.stdout}${child.stderr}` };
}

function caseDir(): { dir: string; dbPath: string } {
  const dir = mkdtempSync(join(root, 'case-'));
  const dbPath = join(dir, 'm.db');
  copyFileSync(template, dbPath);
  writeBenchmarkQueries(dir);
  return { dir, dbPath };
}

/** 후보 생성은 DB 를 열기 전에 queries.json 을 읽는다. */
function writeBenchmarkQueries(dir: string): void {
  mkdirSync(join(dir, 'bench'));
  writeFileSync(join(dir, 'bench', 'queries.json'), JSON.stringify([{ query_id: 'q1', query: 'zebra' }]));
  writeFileSync(
    join(dir, 'bench', 'corpus.jsonl'),
    `${JSON.stringify({ benchmark_id: 'bench_seed', source_memory_id: 'mem_seed', type: 'semantic', tags: [], created_at: '2026-01-01 00:00:00', content: 'zebra note' })}\n`,
  );
}

const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
const dbFiles = (dir: string) => readdirSync(dir).filter((name) => name.startsWith('m.db') && !/-(wal|shm)$/.test(name));
function versions(dbPath: string): unknown[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.prepare('SELECT version FROM memento_schema_version ORDER BY version').all();
  } finally {
    db.close();
  }
}

beforeAll(() => {
  execFileSync(process.execPath, [initJs], { cwd: root, env: env(root, template), stdio: 'pipe' });
  // ground truth 생성은 기억이 하나도 없으면 exit 1 이다.
  // 트리거가 연결에 등록한 SQL 함수를 부르므로 서버와 같은 연결로 넣는다.
  const insert = `
    const { initializeDatabase, closeDatabase } = await import(${JSON.stringify(pathToFileURL(initJs).href)});
    const db = await initializeDatabase();
    db.prepare("INSERT INTO memory_item (id, type, content) VALUES ('mem_seed', 'semantic', 'zebra note')").run();
    closeDatabase(db);
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', insert], { cwd: root, env: env(root, template), stdio: 'pipe' });
}, 60_000);
afterAll(() => rmSync(root, { recursive: true, force: true }));

// 벡터 검색 실패는 빈 결과로 넘어가므로, 결과에 기억이 담겼는지 본다.
it.each([
  [['scripts/generate-ground-truth.ts', '--strategy', 'search', '--queries', 'zebra', '--output', 'gt.json'], 'gt.json', 'mem_seed'],
  [['scripts/generate-search-quality-candidates.ts', '--benchmark-dir', 'bench', '--random-negatives', '0'], 'bench/label-candidates.json', 'bench_seed'],
])('searches a read-only DB and writes what it found: %s (#1878)', (command, output, expected) => {
  const { dir, dbPath } = caseDir();
  chmodSync(dbPath, 0o444);

  const result = run(command, dir, dbPath);

  expect(result.status, result.output).toBe(0);
  expect(readFileSync(join(dir, output), 'utf8')).toContain(expected);
}, 90_000);

describe('생성 스크립트는 잘못된 입력과 실패에 파일을 남기지 않는다 (#2107)', () => {
  const truth = ['scripts/generate-ground-truth.ts', '--output', 'out.json', '--force'];
  const candidates = ['scripts/generate-search-quality-candidates.ts', '--benchmark-dir', 'bench'];
  const candidateFile = 'bench/label-candidates.json';

  function expectRejected(command: string[], output: string, message: string, breakDb = false): void {
    const { dir, dbPath } = caseDir();
    if (breakDb) {
      const db = new Database(dbPath);
      for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as Array<{ name: string }>) {
        db.exec(`DROP TRIGGER "${name}"`);
      }
      db.exec('ALTER TABLE memory_item RENAME COLUMN importance TO x_importance');
      db.close();
    }
    writeFileSync(join(dir, output), 'keep');

    const result = run(command, dir, dbPath);

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(message);
    expect(readFileSync(join(dir, output), 'utf8')).toBe('keep');
  }

  it.each([
    [[...truth, '--strategy', 'search'], '--queries'],
    [[...truth, '--strategy', 'serach'], '--strategy'],
    [[...truth, '--relevant-count', '0'], '--relevant-count'],
    [[...truth, '--seed', 'abc'], '--seed'],
    [[...truth, '--queries'], '--queries'],
    [[...truth, '--querys', 'zebra'], '--querys'],
    [[...truth, '--queries', ''], '--queries'],
  ])('ground truth 인자 거절: %s', (command, message) => {
    expectRejected(command, 'out.json', message);
  }, 90_000);

  it.each([
    [[...candidates, '--limit', 'abc'], '--limit'],
    [[...candidates, '--limit', '3O'], '--limit'],
    [[...candidates, '--random-negatives', '-1'], '--random-negatives'],
  ])('후보 생성 인자 거절: %s', (command, message) => {
    expectRejected(command, candidateFile, message);
  }, 90_000);

  it('ground truth 검색이 실패하면 exit 1 이다', () => {
    expectRejected([...truth, '--strategy', 'search', '--queries', 'zebra'], 'out.json', 'zebra', true);
  }, 90_000);

  it('후보 생성 검색이 실패하면 exit 1 이다', () => {
    expectRejected(candidates, candidateFile, 'q1', true);
  }, 90_000);

  it('검색 결과가 corpus 와 맞지 않으면 후보 파일을 덮지 않는다', () => {
    const { dir, dbPath } = caseDir();
    writeFileSync(join(dir, 'bench', 'corpus.jsonl'), '');
    writeFileSync(join(dir, candidateFile), 'keep');

    const result = run(candidates, dir, dbPath);

    expect(result.status, result.output).toBe(1);
    expect(readFileSync(join(dir, candidateFile), 'utf8')).toBe('keep');
  }, 90_000);

  it('대체된 기억은 정답 후보에 넣지 않는다', () => {
    const { dir, dbPath } = caseDir();
    const db = new Database(dbPath);
    for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as Array<{ name: string }>) {
      db.exec(`DROP TRIGGER "${name}"`);
    }
    db.prepare("INSERT INTO memory_item (id, type, content) VALUES ('mem_new', 'semantic', 'zebra new')").run();
    db.prepare("UPDATE memory_item SET superseded_by = 'mem_new' WHERE id = 'mem_seed'").run();
    db.close();

    const result = run([...truth, '--strategy', 'first'], dir, dbPath);

    expect(result.status, result.output).toBe(0);
    const written = readFileSync(join(dir, 'out.json'), 'utf8');
    expect(written).toContain('mem_new');
    expect(written).not.toContain('mem_seed');
  }, 90_000);

  it('삭제된 기억은 정답 후보에 넣지 않는다', () => {
    const { dir, dbPath } = caseDir();
    const db = new Database(dbPath);
    for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as Array<{ name: string }>) {
      db.exec(`DROP TRIGGER "${name}"`);
    }
    db.prepare("INSERT INTO memory_item (id, type, content, is_deleted) VALUES ('mem_gone', 'semantic', 'zebra gone', 1)").run();
    db.close();

    const result = run([...truth, '--strategy', 'first'], dir, dbPath);

    expect(result.status, result.output).toBe(0);
    const written = readFileSync(join(dir, 'out.json'), 'utf8');
    expect(written).toContain('mem_seed');
    expect(written).not.toContain('mem_gone');
  }, 90_000);
});

describe.each(COMMANDS)('query-only CLI %s %s (#1874)', (...command) => {
  it('reads a read-only DB file without changing it', () => {
    const { dir, dbPath } = caseDir();
    chmodSync(dbPath, 0o444);
    const before = sha(dbPath);

    const result = run(command, dir, dbPath);

    expect(result.status, result.output).toBe(0);
    expect(sha(dbPath)).toBe(before);
    expect(dbFiles(dir)).toEqual(['m.db']);
  }, 90_000);

  it('refuses a DB with a pending migration and leaves it as it was', () => {
    const { dir, dbPath } = caseDir();
    const seed = new Database(dbPath);
    expect(seed.prepare(`DELETE FROM memento_schema_version WHERE version = '70.0'`).run().changes).toBe(1);
    seed.close();
    const before = { sha: sha(dbPath), versions: versions(dbPath) };

    const result = run(command, dir, dbPath);

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('대기 중인 마이그레이션');
    expect({ sha: sha(dbPath), versions: versions(dbPath) }).toEqual(before);
    expect(dbFiles(dir)).toEqual(['m.db']);
  }, 90_000);

  it('does not create a missing DB', () => {
    const dir = mkdtempSync(join(root, 'missing-'));
    const dbPath = join(dir, 'm.db');
    writeBenchmarkQueries(dir);

    const result = run(command, dir, dbPath);

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('DB 파일이 없습니다');
    expect(existsSync(dbPath)).toBe(false);
  }, 90_000);
});

// compare-db-schema 는 위 명령 표에 넣지 않는다. 대기 중인 마이그레이션이 있거나 스키마가 빠진 DB 를 비교하는 것이
// 목적이라 그런 DB 를 거부하지 않는다. 대신 대상 DB 를 바꾸지 않는다는 성질을 따로 고정한다 (#1883).
it('compare-db-schema reads a read-only target without changing it and finds no difference on a fresh DB (#1883)', () => {
  const { dir, dbPath } = caseDir();
  chmodSync(dbPath, 0o444);
  const before = sha(dbPath);

  const child = spawnSync(process.execPath, ['--import', tsx, join(repoRoot, 'scripts/compare-db-schema.ts'), dbPath], {
    cwd: dir,
    env: env(dir, join(dir, 'must-not-be-used.db')),
    encoding: 'utf8',
  });

  expect(child.status, `${child.stdout}${child.stderr}`).toBe(0);
  expect(child.stdout).toContain('differences\t0');
  expect(sha(dbPath)).toBe(before);
  expect(dbFiles(dir)).toEqual(['m.db']);
}, 90_000);

it('a mistyped quality-thresholds command leaves an outdated DB as it was (#1874)', () => {
  const { dir, dbPath } = caseDir();
  const seed = new Database(dbPath);
  seed.prepare(`DELETE FROM memento_schema_version WHERE version = '70.0'`).run();
  seed.close();
  const before = sha(dbPath);

  const result = run(['scripts/quality-thresholds.ts', 'lsit'], dir, dbPath);

  expect(result.status, result.output).toBe(1);
  expect(sha(dbPath)).toBe(before);
}, 90_000);

/** 조회 모드만 읽기 전용이다. 같은 진입점의 쓰기 모드는 전처럼 대기 중인 마이그레이션을 적용한다. */
const WRITE_MODES: ReadonlyArray<readonly [string, ...string[]]> = [
  ['packages/memento-server/src/scripts/reindex-embeddings.ts'],
  ['packages/memento-server/src/scripts/check-and-fix-trigger.ts', '--fix'],
  ['scripts/quality-thresholds.ts', 'init'],
  ['scripts/quality-report.ts'],
  ['packages/memento-server/src/scripts/db-residue-cleanup.ts', 'cleanup-embeddings', '--apply'],
  ['packages/memento-server/src/scripts/db-residue-cleanup.ts', 'cleanup-rule-relations', '--apply'],
];

it.each(WRITE_MODES)('write mode %s %s still applies a pending migration (#1874)', (...command) => {
  const { dir, dbPath } = caseDir();
  const seed = new Database(dbPath);
  seed.prepare(`DELETE FROM memento_schema_version WHERE version = '70.0'`).run();
  seed.close();

  const result = run(command, dir, dbPath);

  expect(result.status, result.output).toBe(0);
  expect(versions(dbPath)).toContainEqual({ version: '70.0' });
  // 쓰기 명령은 여는 DB 를 먼저 알린다 (#2093, #2091).
  if (command[0].startsWith('scripts/') || command[0].startsWith('packages/memento-server/src/scripts/')) {
    expect(result.output).toContain(`DB (쓰기): ${dbPath}`);
  }
}, 90_000);

/**
 * `initializeDatabase`, `createMementoCore` 는 스키마를 고친다. 새 호출처는 아래 목록에 넣기 전에 판단한다.
 * 조회만 하면 `openReadonlyDatabase` 를 쓰고 위 COMMANDS 에 넣는다.
 */
const MAY_CHANGE_THE_DB = [
  // 쓰는 명령
  'packages/memento-server/src/cli/agent-ask/runtime.ts',
  'packages/memento-server/src/server/http-server.ts',
  'packages/memento-server/src/server/index.ts',
  'scripts/memory-import.ts',
  // 조회 모드는 openReadonlyDatabase, 쓰기 모드만 초기화
  'packages/memento-server/src/scripts/reindex-embeddings.ts',
  'packages/memento-server/src/scripts/check-and-fix-trigger.ts',
  'packages/memento-server/src/scripts/db-residue-cleanup.ts',
  'scripts/quality-report.ts',
  'scripts/quality-thresholds.ts',
  // 설치, 임시 DB, 벤치마크 전용 DB
  'packages/memento-server/src/server/test/helpers/test-database.ts',
  'scripts/agent-memory-production-adapter.ts',
  'scripts/auto-setup.js',
  'scripts/bench-release-latency.ts',
  'scripts/bench-supersede-off.ts',
  'scripts/compare-db-schema.ts', // 정답 임시 DB 만 만든다. 대상 DB 는 읽기 전용 (#1883)
  'scripts/lib/benchmark-search-database.ts',
  'scripts/lib/concurrent-recall-seed.ts', // 임시 폴더 안 DB 만 만든다 (assertTempDbPath)
  'scripts/lib/postinstall-db-init.js',
  'scripts/lib/quarantine-gates.ts',
  'scripts/lib/rejection-baseline-database.ts',
  'scripts/quality-benchmark-category-report.ts',
  'scripts/quality-benchmark-length-decay-sweep.ts',
  'scripts/ranking-preview.ts',
  'scripts/replay-supersede-scan-budget.ts', // 사본 DB 에 가짜 판정을 쓴다. 운영 DB 는 입구에서 거부 (#1957)
  'scripts/verify-supersede-integration.ts',
];

it('lists every CLI that may change the DB (#1874)', () => {
  const callers = execFileSync(
    'git',
    ['grep', '--untracked', '-lE', '(initializeDatabase|createMementoCore)\\(', '--', 'scripts', 'packages/memento-server/src'],
    { cwd: repoRoot, encoding: 'utf8' },
  )
    .split('\n')
    .filter((file) => file && !/\.(spec|test)\.|__tests__/.test(file));

  expect(callers.sort()).toEqual([...MAY_CHANGE_THE_DB].sort());
});

/**
 * `initializeDatabase` 를 거치지 않고 쓰기로 여는 곳은 위 목록에 걸리지 않는다 (#1894).
 * 대기 중인 마이그레이션 확인 없이 쓰므로 새 호출처는 판단하고 넣는다.
 */
const OPENS_FOR_WRITE = [
  'packages/memento-server/src/cli/review-queue-cleanup.ts', // --execute 만 쓰고 자체 스키마 확인이 있다
  'packages/memento-server/src/scripts/db-vacuum.ts', // VACUUM 은 스키마를 보지 않는다
  'packages/memento-server/src/scripts/lib/cli.ts', // openDb 정의
  'packages/memento-server/src/scripts/record-old-schema-baseline.ts', // 004 에서 멈춘 DB 라 초기화를 못 한다. --apply 만 쓴다
  'scripts/backfill-relations-jev.mjs', // --apply 만 쓴다
  'scripts/forgetting-dry-run.ts', // 사본 DB
  'scripts/lib/cli-runtime.js', // openDb 정의
  'scripts/measure-cluster-judge-restart.ts', // 측정용 DB
  'scripts/restore-memory-db-from-corrupt.mjs', // 손상 DB 복구
];

it('lists every CLI that opens a DB for writing by itself (#1894)', () => {
  const lines = execFileSync(
    'git',
    ['grep', '--untracked', '-E', '(openDb|new Database)\\(', '--', 'scripts', 'packages/memento-server/src'],
    { cwd: repoRoot, encoding: 'utf8' },
  )
    .split('\n')
    .filter((line) => line && !/\.(spec|test)\.|__tests__/.test(line) && !/':memory:'|readonly: true/.test(line));

  expect([...new Set(lines.map((line) => line.split(':')[0]!))].sort()).toEqual(OPENS_FOR_WRITE);
});
