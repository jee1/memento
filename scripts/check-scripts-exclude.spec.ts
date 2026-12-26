import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const tsx = createRequire(import.meta.url).resolve('tsx/cli');

describe('CI 점검 스크립트의 기본 제외 규칙', () => {
  const dir = mkdtempSync(join(tmpdir(), 'check-exclude-'));
  // 검사할 파일이 하나도 없으면 스크립트가 1 로 끝나므로 깨끗한 파일을 함께 둔다
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src', 'clean.ts'), 'export {};');
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it.each([
    ['check-path-traversal.ts', `readFile('../outside.txt');`],
    ['check-pii-masking.ts', `logger.info(value);`],
  ])('%s 는 이름이 d.ts 로 끝나는 일반 소스를 검사한다', (script, finding) => {
    const run = (file: string) => {
      const target = join(dir, 'src', file);
      writeFileSync(target, finding);
      const { status } = spawnSync(process.execPath, [tsx, resolve('scripts', script), '--ci', '--directory', 'src'], { cwd: dir });
      rmSync(target);
      return status;
    };

    expect(run('network-guard.ts')).toBe(1);
    expect(run('types.d.ts')).toBe(0);
  }, 30_000);
});
