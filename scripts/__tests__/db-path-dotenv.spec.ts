import { afterAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const repoRoot = resolve(import.meta.dirname, '../..');
const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
const root = mkdtempSync(join(tmpdir(), 'memento-db-path-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/**
 * 없는 DB 에 --apply 하면 열려던 경로를 알리고 멈춘다. db:vacuum 은 core 를 정적 import 해 .env 를 먼저 읽으므로
 * 이 시험에 쓰지 않는다. NODE_ENV 를 지워야 .env 를 읽는다.
 */
function residueApply(cwd: string, extra: NodeJS.ProcessEnv = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: cwd, ...extra };
  delete env.NODE_ENV;
  if (!('DB_PATH' in extra)) delete env.DB_PATH;
  const script = join(repoRoot, 'packages/memento-server/src/scripts/db-residue-cleanup.ts');
  return spawnSync(process.execPath, ['--import', tsx, script, 'cleanup-embeddings', '--apply'], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 60_000,
  });
}

describe('scripts 의 DB 경로는 core 처럼 .env 를 읽는다 (#2093)', () => {
  it.each([
    { name: '.env 만', dotenv: '', envVar: false, expected: 'from-dotenv.db' },
    { name: 'BOM 이 붙은 .env', dotenv: '\uFEFF', envVar: false, expected: 'from-dotenv.db' },
    { name: '환경 변수만', dotenv: null, envVar: true, expected: 'from-env.db' },
    { name: '둘 다면 환경 변수', dotenv: '', envVar: true, expected: 'from-env.db' },
  ])('$name', ({ dotenv, envVar, expected }) => {
    const cwd = mkdtempSync(join(root, 'case-'));
    if (dotenv !== null) writeFileSync(join(cwd, '.env'), `${dotenv}DB_PATH=${join(cwd, 'from-dotenv.db')}\n`);

    const child = residueApply(cwd, envVar ? { DB_PATH: join(cwd, 'from-env.db') } : {});

    expect(child.status).toBe(1);
    expect(child.stdout + child.stderr).toContain(`DB 파일이 없습니다: ${join(cwd, expected)}`);
  }, 90_000);
});
