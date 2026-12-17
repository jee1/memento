/** #2091 npm 운영 명령은 빌드된 진입점을 부르기 전에 빌드 여부를 확인한다. */
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = resolve(import.meta.dirname, '..', '..');

function checkBuilt(...args: string[]) {
  return spawnSync(process.execPath, ['scripts/check-built.mjs', ...args], { cwd: repoRoot, encoding: 'utf8' });
}

describe('check-built.mjs', () => {
  it('passes when the file exists', () => {
    const result = checkBuilt('package.json');
    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain('빌드 결과가 없습니다');
  });

  it('tells the user to build when the entry point is missing', () => {
    const result = checkBuilt('packages/memento-server/dist/no-such-entry.js');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('빌드 결과가 없습니다: packages/memento-server/dist/no-such-entry.js');
    expect(result.stderr).toContain('먼저 npm run build 를 실행하세요.');
  });

  it('needs at least one path', () => {
    expect(checkBuilt().status).toBe(2);
  });

  it('warns when a package was built before its latest source change, and runs on', () => {
    const root = mkdtempSync(join(tmpdir(), 'memento-check-built-'));
    try {
      mkdirSync(join(root, 'scripts'));
      copyFileSync(resolve(repoRoot, 'scripts/check-built.mjs'), join(root, 'scripts/check-built.mjs'));
      for (const dir of ['src/__tests__', 'dist']) mkdirSync(join(root, 'packages/memento-core', dir), { recursive: true });
      const file = (path: string, seconds: number) => {
        writeFileSync(join(root, 'packages/memento-core', path), '');
        utimesSync(join(root, 'packages/memento-core', path), seconds, seconds);
      };
      const run = () => spawnSync(process.execPath, ['scripts/check-built.mjs', 'packages/memento-core/dist/entry.js'], { cwd: root, encoding: 'utf8' });

      file('src/entry.ts', 1_000);
      file('dist/entry.js', 2_000);
      file('src/__tests__/entry.spec.ts', 3_000);
      expect(run().stderr).toBe('');

      file('src/entry.ts', 3_000);
      const stale = run();
      expect(stale.status).toBe(0);
      expect(stale.stderr).toContain('packages/memento-core 의 빌드가 소스보다 오래됐습니다');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

it.each(['telemetry', 'ops-report', 'db:check-migration', 'reindex-embeddings', 'db:check-trigger', 'db:fix-trigger', 'db:residue', 'db:vacuum', 'db:record-old-schema-baseline'])(
  'npm run %s checks and runs the same built entry point',
  (name) => {
    const scripts = (JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts;
    const args = name === 'db:fix-trigger' ? ' --fix' : '';
    expect(scripts[name]).toMatch(new RegExp(`^node scripts/check-built\\.mjs (packages/memento-server/dist/\\S+\\.js) && node \\1${args}$`));
  },
);
