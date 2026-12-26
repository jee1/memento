import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const tsx = createRequire(import.meta.url).resolve('tsx/cli');

describe('CI 점검 스크립트의 기본 제외 규칙', () => {
  const dir = mkdtempSync(join(tmpdir(), 'check-exclude-'));
  // 검사할 파일이 하나도 없으면 스크립트가 1 로 끝나므로 깨끗한 파일을 함께 둔다
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src', 'clean.ts'), 'export {};');
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const run = (script: string, args: string[], file: string, finding: string) => {
    const target = join(dir, 'src', file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, finding);
    const { status } = spawnSync(process.execPath, [tsx, resolve('scripts', script), '--ci', '--directory', 'src', ...args], { cwd: dir });
    rmSync(target);
    return status;
  };

  it.each([
    ['check-path-traversal.ts', `readFile('../outside.txt');`, []],
    ['check-pii-masking.ts', `logger.info(value);`, []],
    ['check-sql-injection.ts', `db.exec("SELECT * FROM t WHERE id = " + id);`, []],
    ['count-console-logs.ts', `console.log('x');\nconsole.log('y');`, ['--target', '1']],
  ])('%s 는 이름에 d.ts 나 dist 가 든 일반 소스를 검사하고 선언 파일과 dist 폴더는 건너뛴다', (script, finding, args) => {
    expect(run(script, args, 'network-guard.ts', finding)).toBe(1);
    expect(run(script, args, 'sync-dist.ts', finding)).toBe(1);
    expect(run(script, args, 'types.d.ts', finding)).toBe(0);
    expect(run(script, args, 'dist/built.ts', finding)).toBe(0);
  }, 30_000);
});
