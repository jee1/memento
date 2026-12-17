import { afterAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const repoRoot = resolve(import.meta.dirname, '../..');
const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
const root = mkdtempSync(join(tmpdir(), 'memento-db-path-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/**
 * 없는 DB 에 쓰기 명령을 돌리면 열려던 경로를 알리고 멈춘다. 두 명령 모두 경로를 정하기 전에 core 를 부르지 않아
 * resolveDbPath 의 .env 읽기만 본다. NODE_ENV 를 지워야 .env 를 읽는다.
 */
const WRITE_COMMANDS = {
  residue: ['packages/memento-server/src/scripts/db-residue-cleanup.ts', 'cleanup-embeddings', '--apply'],
  vacuum: ['packages/memento-server/src/scripts/db-vacuum.ts'],
} as const;

function writeCommand(command: keyof typeof WRITE_COMMANDS, cwd: string, extra: NodeJS.ProcessEnv = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: cwd, ...extra };
  delete env.NODE_ENV;
  if (!('DB_PATH' in extra)) delete env.DB_PATH;
  const [script, ...args] = WRITE_COMMANDS[command];
  return spawnSync(process.execPath, ['--import', tsx, join(repoRoot, script), ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 60_000,
  });
}

describe('scripts 의 DB 경로는 core 처럼 .env 를 읽는다 (#2093)', () => {
  it.each((['residue', 'vacuum'] as const).flatMap((command) => [
    { command, name: '.env 만', dotenv: '', envVar: false, expected: 'from-dotenv.db' },
    { command, name: 'BOM 이 붙은 .env', dotenv: '\uFEFF', envVar: false, expected: 'from-dotenv.db' },
    { command, name: '환경 변수만', dotenv: null, envVar: true, expected: 'from-env.db' },
    { command, name: '둘 다면 환경 변수', dotenv: '', envVar: true, expected: 'from-env.db' },
  ]))('$command: $name', ({ command, dotenv, envVar, expected }) => {
    const cwd = mkdtempSync(join(root, 'case-'));
    if (dotenv !== null) writeFileSync(join(cwd, '.env'), `${dotenv}DB_PATH=${join(cwd, 'from-dotenv.db')}\n`);

    const child = writeCommand(command, cwd, envVar ? { DB_PATH: join(cwd, 'from-env.db') } : {});

    expect(child.status).toBe(1);
    expect(child.stdout + child.stderr).toContain(`DB 파일이 없습니다: ${join(cwd, expected)}`);
    expect(existsSync(join(cwd, expected))).toBe(false);
  }, 90_000);
});
