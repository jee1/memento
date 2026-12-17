import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const repoRoot = resolve(import.meta.dirname, '../..');
const root = realpathSync(mkdtempSync(join(tmpdir(), 'memento-auto-setup-installed-')));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const PACKAGE_FILES = ['package.json', 'scripts/auto-setup.js', 'scripts/lib/cli-runtime.js', 'scripts/lib/postinstall-db-init.js'];
const CHECKOUT_ONLY = ['node_modules', 'data', '.env', 'start-dev.sh', 'start-prod.sh', 'start-docker.sh', 'package-lock.json'];

type BetterSqlite = 'real' | 'missing' | 'broken';

/** npm 이 의존성을 끌어올린 로컬 설치: <proj>/node_modules/memento-mcp-server 안에는 node_modules 가 없다. */
function installedLayout(betterSqlite: BetterSqlite) {
  const proj = mkdtempSync(join(root, 'proj-'));
  const modules = join(proj, 'node_modules');
  const pkg = join(modules, 'memento-mcp-server');
  for (const file of PACKAGE_FILES) {
    mkdirSync(dirname(join(pkg, file)), { recursive: true });
    copyFileSync(join(repoRoot, file), join(pkg, file));
  }
  const core = join(pkg, 'dist/node_modules/@memento/core/dist');
  mkdirSync(core, { recursive: true });
  writeFileSync(
    join(core, 'index.js'),
    "import { writeFileSync } from 'node:fs';\n"
      + 'export async function initializeDatabase() { writeFileSync(process.env.FAKE_CORE_MARKER, "initialized"); return {}; }\n'
      + 'export function closeDatabase() {}\n'
  );

  symlinkSync(realpathSync(join(repoRoot, 'node_modules/sqlite-vec')), join(modules, 'sqlite-vec'), 'dir');
  if (betterSqlite === 'real') {
    symlinkSync(realpathSync(join(repoRoot, 'node_modules/better-sqlite3')), join(modules, 'better-sqlite3'), 'dir');
  } else if (betterSqlite === 'broken') {
    const dir = join(modules, 'better-sqlite3');
    mkdirSync(dir);
    writeFileSync(join(dir, 'package.json'), '{"name":"better-sqlite3","main":"index.js"}');
    writeFileSync(join(dir, 'index.js'), "module.exports = function () { throw new Error('broken binding'); };");
  }

  const bin = join(proj, 'fake-bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'npm'), '#!/bin/sh\necho "$(pwd) $*" >> "$FAKE_NPM_LOG"\n', { mode: 0o755 });
  return { proj, pkg, bin };
}

function postinstall(betterSqlite: BetterSqlite) {
  const { proj, pkg, bin } = installedLayout(betterSqlite);
  const npmLog = join(proj, 'npm.log');
  const marker = join(proj, 'core-marker');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: proj,
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    FAKE_NPM_LOG: npmLog,
    FAKE_CORE_MARKER: marker,
    npm_lifecycle_event: 'postinstall',
  };
  delete env.NODE_ENV;
  const child = spawnSync(process.execPath, [join(pkg, 'scripts/auto-setup.js')], {
    cwd: pkg,
    env,
    encoding: 'utf8',
    timeout: 60_000,
  });
  return {
    proj,
    child,
    output: child.stdout + child.stderr,
    npmCalls: existsSync(npmLog) ? readFileSync(npmLog, 'utf8').trim().split('\n') : [],
    initializedDb: existsSync(marker) ? readFileSync(marker, 'utf8') : null,
    checkoutLeftovers: CHECKOUT_ONLY.filter((name) => existsSync(join(pkg, name))),
  };
}

describe('설치본 postinstall 은 Node 버전, 네이티브 모듈, DB 초기화만 한다 (#2119)', () => {
  it('끌어올린 의존성을 그대로 쓰고 패키지 폴더에 아무것도 깔거나 만들지 않는다', () => {
    const run = postinstall('real');

    expect(run.child.status, run.output).toBe(0);
    expect(run.npmCalls).toEqual([]);
    expect(run.checkoutLeftovers).toEqual([]);
    expect(run.initializedDb).toBe('initialized');
    expect(run.output).toContain('memento-mcp-server');
    expect(run.output).not.toContain('npm run');
  }, 90_000);

  it('better-sqlite3 를 찾지 못하면 다시 설치하라고 알리고 재빌드하지 않는다', () => {
    const run = postinstall('missing');

    expect(run.child.status, run.output).toBe(1);
    expect(run.output).toContain('better-sqlite3 없이는 DB 를 만들 수 없어 설정을 멈춥니다');
    expect(run.initializedDb).toBeNull();

    expect(run.output).toContain('better-sqlite3 을(를) 찾지 못했습니다. 패키지를 다시 설치하세요: npm install memento-mcp-server');
    expect(run.npmCalls).toEqual([]);
    expect(run.checkoutLeftovers).toEqual([]);
  }, 90_000);

  it('better-sqlite3 가 로드되지 않으면 그 모듈이 설치된 프로젝트에서 재빌드하고, 실패하면 고칠 명령을 알린다', () => {
    const run = postinstall('broken');

    expect(run.child.status, run.output).toBe(1);
    expect(run.output).toContain('better-sqlite3 없이는 DB 를 만들 수 없어 설정을 멈춥니다');
    expect(run.initializedDb).toBeNull();

    expect(run.npmCalls).toEqual([`${run.proj} rebuild better-sqlite3`]);
    expect(run.output).toContain(`cd ${run.proj} && npm rebuild better-sqlite3`);
    expect(run.checkoutLeftovers).toEqual([]);
  }, 90_000);
});
