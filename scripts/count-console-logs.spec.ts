import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const tsx = createRequire(import.meta.url).resolve('tsx/cli');
const script = resolve('scripts', 'count-console-logs.ts');

const clean = {
  'packages/a/src/server/clean.ts': 'export {};',
  'packages/a/src/domains/clean.ts': 'export {};',
};

describe('count-console-logs.ts 의 CI 판정', () => {
  const dirs: string[] = [];
  afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  // 폴더 이름의 test- 는 저장소 상위 경로가 제외 규칙에 걸리지 않는지도 함께 본다
  const spawn = (files: Record<string, string>, args: string[]) => {
    const dir = mkdtempSync(join(tmpdir(), 'test-console-gate-'));
    dirs.push(dir);
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), content);
    }
    return spawnSync(process.execPath, [tsx, script, '--ci', ...args], { cwd: dir, encoding: 'utf-8' });
  };
  const run = (files: Record<string, string>, args: string[]) => spawn(files, args).status;

  it.each(['server', 'domains'])('--core-only 는 packages/*/src/%s 의 console 호출에서 실패한다', (area) => {
    expect(run({ ...clean, [`packages/a/src/${area}/x.ts`]: `console.log('x');` }, ['--core-only'])).toBe(1);
  }, 30_000);

  it.each([
    ['server', 'domains'],
    ['domains', 'server'],
  ])('핵심 폴더 %s 에 검사한 파일이 없으면 그 폴더를 적고 실패한다', (missing, present) => {
    const result = spawn({ [`packages/a/src/${present}/clean.ts`]: 'export {};' }, ['--core-only']);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(`src/${missing}/`);
  }, 30_000);

  it('--directory 로 좁힌 --core-only 는 없는 핵심 폴더를 묻지 않는다', () => {
    const files = { 'packages/a/src/server/clean.ts': 'export {};' };
    expect(run(files, ['--core-only', '--directory', 'packages/a/src'])).toBe(0);
  }, 30_000);

  it('--core-only 는 핵심 밖의 호출, 주석 속 예시, 문자열을 세지 않는다', () => {
    const files = {
      ...clean,
      'packages/a/src/server/x.ts': `/**\n * console.log(\`v: \${v}\`);\n */\n// console.log(1)\nexport const s = 'console.log(2)';\n`,
      'packages/a/src/other/y.ts': `console.log('y');`,
    };
    expect(run(files, ['--core-only'])).toBe(0);
  }, 30_000);

  it('따옴표가 홀수인 줄의 호출도 센다', () => {
    const files = { ...clean, 'packages/a/src/server/x.ts': `console.log("it's");` };
    expect(run(files, ['--core-only'])).toBe(1);
  }, 30_000);

  it.each([
    'packages/a/src/domains/latest-version.ts',
    'packages/a/src/domains/typescripts/x.ts',
  ])('제외 규칙은 이름 일부가 겹치는 일반 소스를 거르지 않는다: %s', (name) => {
    const files = { ...clean, [name]: `console.log('x');` };
    expect(run(files, ['--core-only'])).toBe(1);
  }, 30_000);

  it.each(['globalThis.console.log(1);', 'global.console.log(1);', 'console!.warn(1);'])('%s 도 센다', (code) => {
    expect(run({ ...clean, 'packages/a/src/server/x.ts': code }, ['--core-only'])).toBe(1);
  }, 30_000);

  it('--allow-soft-fail 은 초과와 검사 파일 0개를 통과시킨다', () => {
    const files = { ...clean, 'packages/a/src/server/x.ts': `console.log('x');` };
    expect(run(files, ['--core-only', '--allow-soft-fail'])).toBe(0);
    expect(run({}, ['--core-only', '--allow-soft-fail'])).toBe(0);
  }, 30_000);

  it.each([
    ['packages 가 없다', {}],
    ['남는 파일이 시험뿐이다', { 'packages/a/src/server/x.spec.ts': 'export {};' }],
    ['핵심 모듈 파일이 없다', { 'packages/a/src/other/y.ts': 'export {};' }],
  ])('검사할 파일이 0개면 실패한다: %s', (_name, files) => {
    expect(run(files as Record<string, string>, ['--core-only'])).toBe(1);
  }, 30_000);

  it('--target 0 은 0 으로 동작한다', () => {
    const files = { 'packages/a/src/other/y.ts': `console.log('y');` };
    expect(run(files, ['--target', '0'])).toBe(1);
    expect(run(files, ['--target', '1'])).toBe(0);
  }, 30_000);

  it('--core-only 에서도 --target 이 적용된다', () => {
    const files = { ...clean, 'packages/a/src/server/x.ts': `console.log('x');` };
    expect(run(files, ['--core-only', '--target', '1'])).toBe(0);
  }, 30_000);

  it.each(['abc', '-1', '1.5', ''])('--target "%s" 는 오류다', (value) => {
    const files = { 'packages/a/src/other/y.ts': 'export {};' };
    expect(run(files, ['--target', value])).toBe(1);
  }, 30_000);

  it('등호로 쓴 값도 읽는다', () => {
    const files = { 'packages/a/src/other/y.ts': `console.log('y');` };
    expect(run(files, ['--target=0'])).toBe(1);
    expect(run(files, ['--target=1'])).toBe(0);
    expect(run(files, ['--directory=packages/a/src/none'])).toBe(1);
    const withClean = { ...files, 'packages/a/src/other/z.ts': 'export {};' };
    expect(run(withClean, ['--target=0', '--exclude=**/y.ts', '--directory=packages/a'])).toBe(0);
    expect(spawn(files, ['--format=json']).stdout).toContain('"total": 1');
  }, 30_000);

  it.each([
    ['--unknown'],
    ['--targt=0'],
    ['extra'],
    ['--directory'],
    ['--directory='],
    ['--target='],
    ['--format='],
    ['--exclude'],
    ['--exclude='],
    ['--format', 'xml'],
    ['--ci=false'],
  ])('알 수 없는 인자는 오류다: %s', (...args) => {
    expect(run({ 'packages/a/src/other/y.ts': 'export {};' }, args)).toBe(1);
  }, 30_000);
});
