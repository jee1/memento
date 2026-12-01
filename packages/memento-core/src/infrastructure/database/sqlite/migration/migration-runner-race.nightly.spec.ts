/**
 * #1905 — 두 프로세스가 30~150ms 시차로 같은 DB 를 초기화해도(서버 둘이 함께 뜨는 경우) 기록이
 * 지워지지 않고 다음 기동이 된다. 실패율이 낮은 경쟁이라 반복이 필요해 nightly 로 돈다.
 * 결정적 재현은 migration-runner.race.spec.ts 가 매 PR 에서 본다.
 */
import { spawn } from 'node:child_process';
import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const REPO = resolve(import.meta.dirname, '../../../../../../..');
const FIXTURE = join(REPO, 'tests/fixtures/upgrade-db/seeded-by-1.30.0-c.db.gz');
const CORE_ENTRY = join(REPO, 'packages/memento-core/src/index.ts');
const TSX = import.meta.resolve('tsx');
const DELAYS_MS = [30, 50, 70, 100, 150];
const ROUNDS = 6;

function initialize(dir: string, dbPath: string): Promise<{ code: number | null; output: string }> {
  const script = `
    const { initializeDatabase, closeDatabase } = await import(${JSON.stringify(CORE_ENTRY)});
    closeDatabase(await initializeDatabase(process.env.DB_PATH));
    process.exit(0);`;
  return new Promise((done) => {
    const child = spawn(process.execPath, ['--import', TSX, '--input-type=module', '-e', script], {
      cwd: dir,
      env: { PATH: process.env.PATH ?? '', HOME: join(dir, 'home'), DB_PATH: dbPath, NODE_ENV: 'production', EMBEDDING_PROVIDER: 'tfidf' },
    });
    let output = '';
    child.stdout.on('data', (c: Buffer) => (output += c.toString('utf8')));
    child.stderr.on('data', (c: Buffer) => (output += c.toString('utf8')));
    child.on('exit', (code) => done({ code, output }));
  });
}

describe('staggered concurrent initialization of one DB (#1905)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'memento-1905-race-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ['an old 1.30.0-c DB', true],
    ['an empty folder', false],
  ])('keeps %s bootable with one record per version', async (_label, seeded) => {
    const failures: string[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      for (const delay of DELAYS_MS) {
        const runDir = join(dir, `${round}-${delay}`);
        mkdirSync(join(runDir, 'home'), { recursive: true });
        const dbPath = join(runDir, 'memory.db');
        if (seeded) writeFileSync(dbPath, gunzipSync(readFileSync(FIXTURE)));

        const first = initialize(runDir, dbPath);
        await sleep(delay);
        await Promise.all([first, initialize(runDir, dbPath)]);
        const reboot = await initialize(runDir, dbPath);

        const db = new Database(dbPath, { readonly: true });
        try {
          const duplicates = (db.prepare('SELECT COUNT(*) - COUNT(DISTINCT version) AS n FROM memento_schema_version').get() as { n: number }).n;
          const integrity = db.pragma('integrity_check', { simple: true });
          if (reboot.code !== 0 || duplicates !== 0 || integrity !== 'ok') {
            failures.push(`${round}-${delay}ms reboot=${reboot.code} duplicates=${duplicates} integrity=${String(integrity)} ${reboot.output.slice(-300)}`);
          }
        } finally {
          db.close();
        }
      }
    }
    expect(failures).toEqual([]);
  }, 900_000);
});
