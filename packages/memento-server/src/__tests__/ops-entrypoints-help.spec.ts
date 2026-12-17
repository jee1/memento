/**
 * #2091 npm 운영 명령이 부르는 빌드된 진입점은 --help 로 도움말만 내고 DB 를 만들지 않는다.
 * Docker 이미지에는 이 dist 만 실린다.
 *
 * `src/scripts/` 가 아니라 `src/__tests__/` 에 둔다. `vitest --run scripts` 는 경로 부분문자열로 잡아서
 * memento-server 를 빌드하지 않는 test-scripts 잡이 집어가면 dist 가 없다고 실패한다.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';

const ENTRYPOINTS = [
  'telemetry-cli.js',
  'ops-report-cli.js',
  'scripts/check-migration-status.js',
  'scripts/reindex-embeddings.js',
  'scripts/check-and-fix-trigger.js',
  'scripts/db-residue-cleanup.js',
  'scripts/db-vacuum.js',
  'scripts/record-old-schema-baseline.js',
];

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it.each(ENTRYPOINTS)('dist/%s --help prints usage without creating the DB', (entry) => {
  const script = fileURLToPath(new URL(`../../dist/${entry}`, import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'memento-ops-help-'));
  dirs.push(dir);
  const dbPath = join(dir, 'memory.db');
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: dir, DB_PATH: dbPath, NODE_ENV: 'test' };
  delete env.MEMENTO_CONFIG_DIR;

  const result = spawnSync(process.execPath, [script, '--help'], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 });

  expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
  expect(result.stdout).toMatch(/사용법|Usage|--help/);
  expect(existsSync(dbPath)).toBe(false);
});
