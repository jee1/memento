/**
 * #1861 — `npm run db:init` 은 저장소 체크아웃에서 DB 를 만드는 명시 명령이다.
 * 빌드된 init.js 가 실제로 cwd `.env` 의 DB_PATH 에 DB 를 만들고, core 를 import 만 하는 프로세스는 건드리지 않는다.
 */
import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const repoRoot = resolve(import.meta.dirname, '..', '..');
const initJs = join(repoRoot, 'packages/memento-core/dist/infrastructure/database/sqlite/init.js');

function isolatedEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
  delete env.DB_PATH;
  delete env.NODE_ENV;
  return env;
}

describe('db:init CLI (#1861)', () => {
  it('creates the DB at DB_PATH from the .env in its working directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'memento-dbinit-'));
    const dbPath = join(dir, 'from-env.db');
    writeFileSync(join(dir, '.env'), `DB_PATH=${dbPath}\n`);

    execFileSync(process.execPath, [initJs], { cwd: dir, env: isolatedEnv(dir), stdio: 'pipe' });

    expect(existsSync(dbPath)).toBe(true);
    expect(existsSync(join(dir, '.memento'))).toBe(false);
  });

  it('does not run or throw when core is only imported', () => {
    const dir = mkdtempSync(join(tmpdir(), 'memento-dbinit-import-'));
    const dbPath = join(dir, 'untouched.db');
    writeFileSync(join(dir, '.env'), `DB_PATH=${dbPath}\n`);

    const out = execFileSync(process.execPath, ['--input-type=module', '-'], {
      cwd: dir,
      env: isolatedEnv(dir),
      input: `await import(${JSON.stringify(initJs)}); console.log('imported');`,
      stdio: 'pipe',
    }).toString();

    expect(out).toContain('imported');
    expect(existsSync(dbPath)).toBe(false);
  });

  it('runs from the repository root so the root .env applies', () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
    expect(pkg.scripts['db:init']).toBe('node packages/memento-core/dist/infrastructure/database/sqlite/init.js');
  });

  it('db:migrate runs the same numbered migrations as db:init, for existing DBs only (#1864)', () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
    expect(pkg.scripts['db:migrate']).toBe(`${pkg.scripts['db:init']} --existing`);
  });

  it('db:migrate refuses a missing DB instead of creating an empty one (#1864)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'memento-dbmigrate-missing-'));
    const dbPath = join(dir, 'missing.db');
    writeFileSync(join(dir, '.env'), `DB_PATH=${dbPath}\n`);

    const run = spawnSync(process.execPath, [initJs, '--existing'], { cwd: dir, env: isolatedEnv(dir), stdio: 'pipe' });

    expect(run.status).toBe(1);
    expect(existsSync(dbPath)).toBe(false);
  });

  it('db:migrate applies a pending numbered migration to an existing DB (#1864)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'memento-dbmigrate-existing-'));
    const dbPath = join(dir, 'existing.db');
    writeFileSync(join(dir, '.env'), `DB_PATH=${dbPath}\n`);
    execFileSync(process.execPath, [initJs], { cwd: dir, env: isolatedEnv(dir), stdio: 'pipe' });
    const latest = (db: Database.Database) =>
      db.prepare(`SELECT checksum FROM memento_schema_version WHERE version = '70.0'`).get() as { checksum: string } | undefined;
    const seed = new Database(dbPath);
    seed.prepare(`DELETE FROM memento_schema_version WHERE version = '70.0'`).run();
    expect(latest(seed)).toBeUndefined();
    seed.close();

    const run = spawnSync(process.execPath, [initJs, '--existing'], { cwd: dir, env: isolatedEnv(dir), stdio: 'pipe' });

    expect(run.status).toBe(0);
    const after = new Database(dbPath, { readonly: true });
    expect(latest(after)).toBeDefined();
    expect(latest(after)?.checksum).not.toBe('bundled-schema-sql');
    after.close();
  });
});
