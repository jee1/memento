/** #2091 npm 운영 명령은 빌드된 진입점을 부르기 전에 빌드 여부를 확인한다. */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = resolve(import.meta.dirname, '..', '..');

function checkBuilt(...args: string[]) {
  return spawnSync(process.execPath, ['scripts/check-built.mjs', ...args], { cwd: repoRoot, encoding: 'utf8' });
}

describe('check-built.mjs', () => {
  it('passes quietly when the file exists', () => {
    const result = checkBuilt('package.json');
    expect(result.status).toBe(0);
    expect(`${result.stdout}${result.stderr}`).toBe('');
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
});

it.each(['telemetry', 'ops-report', 'db:check-migration', 'reindex-embeddings'])(
  'npm run %s checks and runs the same built entry point',
  (name) => {
    const scripts = (JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts;
    expect(scripts[name]).toMatch(/^node scripts\/check-built\.mjs (packages\/memento-server\/dist\/\S+\.js) && node \1$/);
  },
);
