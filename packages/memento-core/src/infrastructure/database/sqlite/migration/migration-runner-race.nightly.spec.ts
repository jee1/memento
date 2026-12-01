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
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { diffSchemas, readSchemaShape, type SchemaShape } from '../../../../../../../scripts/lib/schema-diff.js';
import { closeDatabase, initializeDatabase } from '../init.js';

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

/** 출력에서 첫 오류 줄. 스택 끝보다 원인이 보인다. */
function firstError(output: string): string {
  return output.match(/사전 검사 실패: [^\n]{0,200}|Error: [^\n`]{0,200}/)?.[0] ?? output.slice(-240);
}

/**
 * 진 쪽 프로세스가 그 기동에서만 실패하는 알려진 경우: 마이그레이션 전 백업 실패, 잠금 대기 초과,
 * 기동 첫 무결성 사전 점검 실패(드묾). DB 는 멀쩡하고 재기동하면 된다(아래 reboot 로 확인). 그 밖의 실패만 센다.
 */
const EXPECTED_LOSER_FAILURE = /마이그레이션 전 백업을 만들지 못해|쓰기 잠금을 오래 잡고|데이터베이스 사전 검사 실패/;

describe('staggered concurrent initialization of one DB (#1905)', () => {
  let dir: string;
  let freshShape: SchemaShape;

  beforeAll(async () => {
    const freshDir = mkdtempSync(join(tmpdir(), 'memento-1905-fresh-'));
    try {
      const fresh = await initializeDatabase(join(freshDir, 'fresh.db'));
      freshShape = readSchemaShape(fresh);
      closeDatabase(fresh);
    } finally {
      rmSync(freshDir, { recursive: true, force: true });
    }
  });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'memento-1905-race-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ['an old 1.30.0-c DB', true],
    ['an empty folder', false],
  ])('keeps %s bootable with the fresh schema', async (_label, seeded) => {
    const failures: string[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      for (const delay of DELAYS_MS) {
        const runDir = join(dir, `${round}-${delay}`);
        mkdirSync(join(runDir, 'home'), { recursive: true });
        const dbPath = join(runDir, 'memory.db');
        if (seeded) writeFileSync(dbPath, gunzipSync(readFileSync(FIXTURE)));

        const first = initialize(runDir, dbPath);
        await sleep(delay);
        const concurrent = await Promise.all([first, initialize(runDir, dbPath)]);
        const reboot = await initialize(runDir, dbPath);

        const unexpected = concurrent.filter((r) => r.code !== 0 && !EXPECTED_LOSER_FAILURE.test(r.output));
        const db = new Database(dbPath, { readonly: true });
        try {
          const integrity = db.pragma('integrity_check', { simple: true });
          const schemaDiff = diffSchemas(freshShape, readSchemaShape(db)).filter((d) => d.name !== 'memory_item.created_at');
          if (reboot.code !== 0 || integrity !== 'ok' || schemaDiff.length > 0 || unexpected.length > 0) {
            failures.push(
              `${round}-${delay}ms reboot=${reboot.code} integrity=${String(integrity)} diff=${JSON.stringify(schemaDiff)} ` +
                `unexpected=${unexpected.map((r) => firstError(r.output)).join(' | ')} reboot=${reboot.code === 0 ? 'ok' : firstError(reboot.output)}`,
            );
          }
        } finally {
          db.close();
        }
      }
    }
    expect(failures).toEqual([]);
  }, 900_000);
});
