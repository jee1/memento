import { afterAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';

const repoRoot = resolve(import.meta.dirname, '../..');
const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
const root = mkdtempSync(join(tmpdir(), 'memento-db-path-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function makeDb(path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  new Database(path).exec('CREATE TABLE t (n)').close();
  return path;
}

/** db:vacuum 을 임시 HOME, 임시 cwd 에서 돌린다. NODE_ENV 를 지워야 .env 를 읽는다. */
function vacuum(cwd: string, extra: NodeJS.ProcessEnv = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: cwd, ...extra };
  delete env.NODE_ENV;
  if (!('DB_PATH' in extra)) delete env.DB_PATH;
  return spawnSync(process.execPath, ['--import', tsx, join(repoRoot, 'scripts/db-vacuum.ts')], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 60_000,
  });
}

describe('scripts 의 DB 경로는 core 처럼 .env 를 읽는다 (#2093)', () => {
  it.each([
    { name: '.env 만', dotenv: true, envVar: false, expected: 'from-dotenv.db' },
    { name: '환경 변수만', dotenv: false, envVar: true, expected: 'from-env.db' },
    { name: '둘 다면 환경 변수', dotenv: true, envVar: true, expected: 'from-env.db' },
  ])('$name', ({ dotenv, envVar, expected }) => {
    const cwd = mkdtempSync(join(root, 'case-'));
    const paths = { 'from-dotenv.db': makeDb(join(cwd, 'from-dotenv.db')), 'from-env.db': makeDb(join(cwd, 'from-env.db')) };
    if (dotenv) writeFileSync(join(cwd, '.env'), `DB_PATH=${paths['from-dotenv.db']}\n`);

    const child = vacuum(cwd, envVar ? { DB_PATH: paths['from-env.db'] } : {});

    expect(child.status, child.stderr).toBe(0);
    expect(child.stderr).toContain(`DB (쓰기): ${paths[expected as keyof typeof paths]}\n`);
    expect(JSON.parse(child.stdout).ok).toBe(true);
  }, 90_000);
});
