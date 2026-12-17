/**
 * #1894 — 벡터 표 복구 CLI 는 exit code 가 아니라 결과 행 수로 본다. 실제 진입점을 하위 프로세스로 돌린다.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { closeDatabase, initializeDatabase } from '@memento/core';

const repoRoot = resolve(import.meta.dirname, '..', '..');
const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
const root = mkdtempSync(join(tmpdir(), 'memento-vec-repair-'));
const vector = JSON.stringify(Array(512).fill(0.1));

afterAll(() => rmSync(root, { recursive: true, force: true }));

function run(dbPath: string, script: string, ...args: string[]) {
  const dir = resolve(dbPath, '..');
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: 'test', HOME: dir, DB_PATH: dbPath, BATCH_SCHEDULER_ENABLED: 'false' };
  delete env.MEMENTO_CONFIG_DIR;
  const child = spawnSync(process.execPath, ['--import', tsx, join(repoRoot, script), ...args], { cwd: dir, env, encoding: 'utf8', timeout: 120_000 });
  return { status: child.status, output: `${child.stdout}${child.stderr}` };
}

/** breakSql 로 트리거를 망가뜨린 뒤 tfidf 임베딩 1행을 저장한다. */
async function dbWith({ breakSql = '', dimensions = 512 }) {
  const dbPath = join(mkdtempSync(join(root, 'case-')), 'm.db');
  const db = await initializeDatabase(dbPath);
  db.exec(breakSql);
  db.prepare("INSERT INTO memory_item (id, type, content) VALUES ('mem_a', 'semantic', 'a')").run();
  const id = db
    .prepare(
      `INSERT INTO memory_embedding (memory_id, embedding_provider, projection_type, embedding, dim, dimensions)
       VALUES ('mem_a', 'tfidf', 'native', ?, 512, ?)`,
    )
    .run(vector, dimensions).lastInsertRowid;
  closeDatabase(db);
  return { dbPath, id: Number(id) };
}

/** 읽는 쪽이 DB 를 고치지 않게 better-sqlite3 로 직접 연다. */
function inspect<T>(dbPath: string, query: (db: Database.Database) => T): T {
  const db = new Database(dbPath);
  try {
    sqliteVec.load(db);
    db.function('normalize_reflection_notes', { deterministic: true }, (notes) => notes); // memory_item 트리거가 부른다
    return query(db);
  } finally {
    db.close();
  }
}

const state = (dbPath: string) =>
  inspect(dbPath, (db) => ({
    embeddings: db.prepare('SELECT COUNT(*) FROM memory_embedding').pluck().get(),
    vec: db.prepare('SELECT COUNT(*) FROM memory_item_vec_tfidf').pluck().get(),
    triggers: db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'memory_embedding_vec_%' ORDER BY name").pluck().all(),
  }));

const TRIGGERS = ['memory_embedding_vec_delete', 'memory_embedding_vec_insert', 'memory_embedding_vec_update'];

describe('vector table repair CLIs (#1894)', () => {
  it('db-residue cleanup-embeddings --apply deletes dimensions=0 rows and their vec rows', async () => {
    const { dbPath, id } = await dbWith({ dimensions: 0 });
    // 벡터가 남아 있으면 초기화가 dimensions 를 채운다. 지울 대상은 벡터가 빈 행이다.
    inspect(dbPath, (db) => db.prepare('UPDATE memory_embedding SET embedding = NULL WHERE id = ?').run(id));
    // 초기화의 UPDATE 가 vec 행을 먼저 지우지 않게 해, delete 트리거가 지우는지 본다.
    inspect(dbPath, (db) => db.exec('DROP TRIGGER memory_embedding_vec_update; DELETE FROM memory_item_vec_tfidf'));
    inspect(dbPath, (db) => db.prepare('INSERT INTO memory_item_vec_tfidf (rowid, embedding) VALUES (CAST(? AS INTEGER), ?)').run(id, vector));
    expect(state(dbPath)).toMatchObject({ embeddings: 1, vec: 1 });

    const child = run(dbPath, 'packages/memento-server/src/scripts/db-residue-cleanup.ts', 'cleanup-embeddings', '--apply');

    expect(child.status, child.output).toBe(0);
    expect(state(dbPath)).toMatchObject({ embeddings: 0, vec: 0 });
  }, 120_000);

  it.each([
    { name: 'missing insert trigger', breakSql: 'DROP TRIGGER memory_embedding_vec_insert' },
    {
      name: 'missing insert and delete triggers',
      breakSql: 'DROP TRIGGER memory_embedding_vec_insert; DROP TRIGGER memory_embedding_vec_delete',
    },
    {
      name: 'insert trigger that does nothing',
      breakSql: 'DROP TRIGGER memory_embedding_vec_insert; CREATE TRIGGER memory_embedding_vec_insert AFTER INSERT ON memory_embedding BEGIN SELECT 1; END',
    },
  ])('check-and-fix-trigger --fix restores triggers and fills the vec row: $name', async ({ breakSql }) => {
    const { dbPath } = await dbWith({ breakSql });
    expect(state(dbPath).vec).toBe(0);
    const check = run(dbPath, 'packages/memento-server/src/scripts/check-and-fix-trigger.ts');
    expect(check.status, check.output).toBe(1);

    // 두 번 돌려도 같은 결과다
    for (let attempt = 0; attempt < 2; attempt++) {
      const fix = run(dbPath, 'packages/memento-server/src/scripts/check-and-fix-trigger.ts', '--fix');
      expect(fix.status, fix.output).toBe(0);
      expect(state(dbPath)).toEqual({ embeddings: 1, vec: 1, triggers: TRIGGERS });
    }
  }, 120_000);

  it('check-and-fix-trigger --fix fills the vec row even when the triggers are already correct', async () => {
    const { dbPath } = await dbWith({});
    inspect(dbPath, (db) => db.exec('DELETE FROM memory_item_vec_tfidf'));

    const fix = run(dbPath, 'packages/memento-server/src/scripts/check-and-fix-trigger.ts', '--fix');

    expect(fix.status, fix.output).toBe(0);
    expect(state(dbPath).vec).toBe(1);
  }, 120_000);

  it('check-and-fix-trigger --fix replaces stale and orphan vec rows, and the restored triggers work', async () => {
    const { dbPath, id } = await dbWith({});
    const changed = JSON.stringify(Array.from({ length: 512 }, (_, i) => (i === 0 ? 1 : 0)));
    const vecRows = () =>
      inspect(dbPath, (db) => db.prepare('SELECT rowid AS id, vec_to_json(embedding) AS v FROM memory_item_vec_tfidf').all() as { id: number; v: string }[])
        .map((row) => ({ id: row.id, first: (JSON.parse(row.v) as number[])[0] }));
    // update, delete 트리거가 없는 동안 갱신한 행은 옛 벡터로, 지운 행은 주인 없는 행으로 남는다.
    inspect(dbPath, (db) => {
      db.exec('DROP TRIGGER memory_embedding_vec_update; DROP TRIGGER memory_embedding_vec_delete');
      db.prepare('UPDATE memory_embedding SET embedding = ? WHERE id = ?').run(changed, id);
      db.prepare('INSERT INTO memory_item_vec_tfidf (rowid, embedding) VALUES (CAST(999999 AS INTEGER), ?)').run(vector);
    });

    const fix = run(dbPath, 'packages/memento-server/src/scripts/check-and-fix-trigger.ts', '--fix');

    expect(fix.status, fix.output).toBe(0);
    expect(vecRows()).toEqual([{ id, first: 1 }]);
    inspect(dbPath, (db) => db.prepare('UPDATE memory_embedding SET embedding = ? WHERE id = ?').run(vector, id));
    expect(vecRows()[0]!.first).toBeCloseTo(0.1);
    inspect(dbPath, (db) => db.prepare('DELETE FROM memory_embedding WHERE id = ?').run(id));
    expect(vecRows()).toEqual([]);
  }, 120_000);

  it('check-and-fix-trigger --fix fills the good rows and names the rows it cannot insert', async () => {
    const { dbPath, id } = await dbWith({ breakSql: 'DROP TRIGGER memory_embedding_vec_insert' });
    const short = Array(384).fill(0.1);
    const bad = inspect(dbPath, (db) =>
      [Buffer.from(new Float32Array(short).buffer), JSON.stringify(short), null].map((embedding, i) => {
        db.prepare("INSERT INTO memory_item (id, type, content) VALUES (?, 'semantic', 'b')").run(`mem_bad${i}`);
        return Number(
          db
            .prepare(
              `INSERT INTO memory_embedding (memory_id, embedding_provider, projection_type, embedding, dim, dimensions)
               VALUES (?, 'tfidf', 'native', ?, 512, 512)`,
            )
            .run(`mem_bad${i}`, embedding).lastInsertRowid,
        );
      }),
    );

    const fix = run(dbPath, 'packages/memento-server/src/scripts/check-and-fix-trigger.ts', '--fix');

    expect(fix.status, fix.output).toBe(1);
    for (const skipped of bad) expect(fix.output).toContain(`memory_item_vec_tfidf memory_embedding id=${skipped}:`);
    expect(fix.output).toContain('npm run reindex-embeddings -- --provider tfidf');
    expect(fix.output).toContain('memory_item_vec_tfidf: 0행 → 1행 (주인 없는 행 0건 지움)');
    expect(fix.output).toContain('건너뛴 행 3건');
    expect(fix.output).not.toContain('다시 채웠습니다');
    expect(inspect(dbPath, (db) => db.prepare('SELECT rowid FROM memory_item_vec_tfidf').pluck().all())).toEqual([id]);
  }, 120_000);

  it('check-and-fix-trigger treats a delete trigger that skips vec tables as broken', async () => {
    const { dbPath } = await dbWith({
      breakSql: 'DROP TRIGGER memory_embedding_vec_delete; CREATE TRIGGER memory_embedding_vec_delete AFTER DELETE ON memory_embedding BEGIN SELECT 1; END',
    });
    expect(run(dbPath, 'packages/memento-server/src/scripts/check-and-fix-trigger.ts').status).toBe(1);

    const fix = run(dbPath, 'packages/memento-server/src/scripts/check-and-fix-trigger.ts', '--fix');

    expect(fix.status, fix.output).toBe(0);
    inspect(dbPath, (db) => db.prepare('DELETE FROM memory_embedding').run());
    expect(state(dbPath).vec).toBe(0);
  }, 120_000);

  it('db-residue --apply fails on a missing DB instead of creating one', () => {
    const dbPath = join(mkdtempSync(join(root, 'case-')), 'typo.db');

    const child = run(dbPath, 'packages/memento-server/src/scripts/db-residue-cleanup.ts', 'cleanup-embeddings', '--apply');

    expect(child.status, child.output).toBe(1);
    expect(existsSync(dbPath)).toBe(false);
  }, 120_000);
});
