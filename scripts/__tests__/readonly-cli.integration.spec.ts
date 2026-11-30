/**
 * #1874 — 조회만 하는 CLI 는 대상 DB 를 고치지 않는다.
 * 실제 진입점을 하위 프로세스로 돌린다. 낡은 DB 가 없으면 마이그레이션을 돌리는 코드도 통과하므로 반드시 함께 본다.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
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
  ['scripts/reindex-embeddings.ts', '--dry-run'],
  ['scripts/forgetting-events-query.ts'],
  ['scripts/memory-export.ts', '--output', 'export.jsonl', '--include-relations'],
  ['scripts/debug-embeddings.js'],
  ['scripts/export-search-quality-benchmark.ts', '--dry-run'],
  ['scripts/check-and-fix-trigger.ts'],
  ['scripts/quality-thresholds.ts', 'list'],
  ['scripts/quality-report.ts', '--skip-measure'],
  ['scripts/migrate-embedding-data.js', 'analyze'],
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
  return { dir, dbPath };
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
}, 60_000);
afterAll(() => rmSync(root, { recursive: true, force: true }));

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
  ['scripts/reindex-embeddings.ts'],
  ['scripts/check-and-fix-trigger.ts', '--fix'],
  ['scripts/quality-thresholds.ts', 'init'],
  ['scripts/quality-report.ts'],
];

it.each(WRITE_MODES)('write mode %s %s still applies a pending migration (#1874)', (...command) => {
  const { dir, dbPath } = caseDir();
  const seed = new Database(dbPath);
  seed.prepare(`DELETE FROM memento_schema_version WHERE version = '70.0'`).run();
  seed.close();

  const result = run(command, dir, dbPath);

  expect(result.status, result.output).toBe(0);
  expect(versions(dbPath)).toContainEqual({ version: '70.0' });
}, 90_000);

// migrate 는 연결 뒤 단계가 main 에서부터 실패한다(ESM 의 require, 기다리지 않는 backup). 연결 때의 적용만 본다.
it('write mode migrate-embedding-data migrate still applies a pending migration on connect (#1874)', () => {
  const { dir, dbPath } = caseDir();
  const seed = new Database(dbPath);
  seed.prepare(`DELETE FROM memento_schema_version WHERE version = '70.0'`).run();
  seed.close();

  run(['scripts/migrate-embedding-data.js', 'migrate'], dir, dbPath);

  expect(versions(dbPath)).toContainEqual({ version: '70.0' });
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
  'scripts/fix-tfidf-dimensions.ts',
  'scripts/fix-vector-dimensions.js',
  'scripts/memory-import.ts',
  'scripts/regenerate-embeddings.js',
  // 조회 모드는 openReadonlyDatabase, 쓰기 모드만 초기화
  'packages/memento-server/src/scripts/reindex-embeddings.ts',
  'scripts/check-and-fix-trigger.ts',
  'scripts/migrate-embedding-data.js',
  'scripts/quality-report.ts',
  'scripts/quality-thresholds.ts',
  'scripts/reindex-embeddings.ts',
  // 설치, 임시 DB, 벤치마크 전용 DB
  'packages/memento-server/src/server/test/helpers/test-database.ts',
  'scripts/agent-memory-production-adapter.ts',
  'scripts/auto-setup.js',
  'scripts/bench-release-latency.ts',
  'scripts/bench-supersede-off.ts',
  'scripts/compare-db-schema.ts', // 정답 임시 DB 만 만든다. 대상 DB 는 읽기 전용 (#1883)
  'scripts/lib/benchmark-search-database.ts',
  'scripts/lib/postinstall-db-init.js',
  'scripts/lib/quarantine-gates.ts',
  'scripts/lib/rejection-baseline-database.ts',
  'scripts/quality-benchmark-category-report.ts',
  'scripts/quality-benchmark-length-decay-sweep.ts',
  'scripts/ranking-preview.ts',
  'scripts/verify-supersede-integration.ts',
  // 남은 조회 성격 명령. 검색이 DB 에 쓰는지 확인하지 않았다
  'scripts/generate-ground-truth.ts',
  'scripts/generate-search-quality-candidates.ts',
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
