/**
 * #1890 — 임베딩이나 기억을 쓰는 CLI 는 돌린 뒤 그 결과가 벡터 검색에 잡혀야 한다.
 * exit 0 만 보면 벡터 표에 들어가지 않는 행을 쓰고도 통과한다. 실제 진입점과 실제 로컬 모델을 하위 프로세스로 돌린다.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { closeDatabase, initializeDatabase } from '@memento/core';

const repoRoot = resolve(import.meta.dirname, '..', '..');
const require = createRequire(import.meta.url);
const tsx = pathToFileURL(require.resolve('tsx')).href;
const sqliteVec = pathToFileURL(require.resolve('sqlite-vec')).href;
const coreDist = pathToFileURL(join(repoRoot, 'packages/memento-core/dist/index.js')).href;
const root = mkdtempSync(join(tmpdir(), 'memento-write-cli-'));
const MEMORY_ID = 'mem_write_cli';
const TEXT = '벡터 검색에 잡혀야 하는 기억';

afterAll(() => rmSync(root, { recursive: true, force: true }));

function node(dir: string, dbPath: string, args: string[]) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'test',
    HOME: dir,
    DB_PATH: dbPath,
    EMBEDDING_PROVIDER: 'minilm',
    // CLI 가 띄우는 배치가 누락 임베딩을 대신 채우면 CLI 의 저장 경로를 보는 시험이 아니게 된다.
    BATCH_SCHEDULER_ENABLED: 'false',
  };
  delete env.MEMENTO_CONFIG_DIR;
  // cwd 도 임시 폴더다. cwd/logs 에 쓰는 로거가 저장소를 건드리지 않는다.
  const child = spawnSync(process.execPath, ['--import', tsx, ...args], { cwd: dir, env, encoding: 'utf8', timeout: 120_000 });
  const output = `${child.stdout}${child.stderr}\nsignal=${child.signal} error=${child.error?.message}`;
  return { status: child.status, stdout: child.stdout, output };
}

function runCli(dir: string, dbPath: string, [file, ...args]: readonly string[]): void {
  const child = node(dir, dbPath, [join(repoRoot, file!), ...args]);
  expect(child.status, `${file}\n${child.output}`).toBe(0);
}

/** 서버가 쓰는 검색 경로(MemoryEmbeddingService.searchBySimilarity)가 돌려주는 기억 id. */
function vectorSearch(dir: string, dbPath: string): string[] {
  const code = `
    const core = await import(${JSON.stringify(coreDist)});
    const db = await core.openReadonlyDatabase(process.env.DB_PATH);
    (await import(${JSON.stringify(sqliteVec)})).load(db);
    const outcome = await new core.MemoryEmbeddingService().searchBySimilarity(db, ${JSON.stringify(TEXT)}, { limit: 5 });
    db.close();
    const result = { ids: outcome.results.map((r) => r.id), providers: outcome.query_embedding_providers };
    process.stdout.write('\\nRESULT ' + JSON.stringify(result) + '\\n', () => process.exit(0));
  `;
  const child = node(dir, dbPath, ['--input-type=module', '-e', code]);
  const found = /^RESULT (.*)$/m.exec(child.stdout);
  expect(found, child.output).not.toBeNull();
  // 검색은 실패해도 빈 결과를 돌려준다. 빈 결과를 기대하는 단언이 그 실패로 통과하지 않게 한다.
  expect(child.output).not.toContain('벡터 검색 실패');
  const result = JSON.parse(found![1]!) as { ids: string[]; providers?: string[] };
  expect(result.providers, child.output).toEqual(['minilm']);
  return result.ids;
}

async function newDb({ withMemory }: { withMemory: boolean }) {
  const dir = mkdtempSync(join(root, 'case-'));
  const dbPath = join(dir, 'm.db');
  const db = await initializeDatabase(dbPath);
  if (withMemory) {
    db.prepare("INSERT INTO memory_item (id, type, content) VALUES (?, 'semantic', ?)").run(MEMORY_ID, TEXT);
  }
  closeDatabase(db);
  return { dir, dbPath };
}

const REINDEX = 'scripts/reindex-embeddings.ts';

describe('write CLI results reach vector search (#1890)', () => {
  it.each([REINDEX, 'packages/memento-server/src/scripts/reindex-embeddings.ts'])(
    '%s',
    async (script) => {
      const { dir, dbPath } = await newDb({ withMemory: true });
      expect(vectorSearch(dir, dbPath)).toEqual([]);

      runCli(dir, dbPath, [script]);

      expect(vectorSearch(dir, dbPath)).toEqual([MEMORY_ID]);
    },
    300_000,
  );

  it.each([REINDEX, 'packages/memento-server/src/scripts/reindex-embeddings.ts'])(
    '%s removes vec rows that have no memory_embedding row, and only counts them on --dry-run (#1893)',
    async (script) => {
      const { dir, dbPath } = await newDb({ withMemory: true });
      runCli(dir, dbPath, [script]);

      const vec = async <T>(run: (db: Awaited<ReturnType<typeof initializeDatabase>>) => T): Promise<T> => {
        const db = await initializeDatabase(dbPath);
        try {
          return run(db);
        } finally {
          closeDatabase(db);
        }
      };
      const counts = () =>
        vec((db) =>
          ['minilm', 'tfidf'].map(
            (name) =>
              db
                .prepare(
                  `SELECT COUNT(*) AS total,
                     COALESCE(SUM(rowid NOT IN (SELECT id FROM memory_embedding)), 0) AS orphan
                   FROM memory_item_vec_${name}`,
                )
                .get() as { total: number; orphan: number },
          ),
        );
      // rowid 를 크게 잡아 재색인이 새로 만드는 memory_embedding.id 와 겹치지 않게 한다.
      await vec((db) => {
        for (const [name, dimensions] of [['minilm', 384], ['tfidf', 512]] as const) {
          db.prepare(`INSERT INTO memory_item_vec_${name} (rowid, embedding) VALUES (CAST(999999 AS INTEGER), ?)`)
            .run(JSON.stringify(Array(dimensions).fill(0.1)));
        }
      });
      const planted = [{ total: 2, orphan: 1 }, { total: 1, orphan: 1 }];
      expect(await counts()).toEqual(planted);
      const reindexed = (args: string[]) => {
        const child = node(dir, dbPath, [join(repoRoot, script), ...args]);
        expect(child.status, child.output).toBe(0);
        return JSON.parse(child.stdout.trim().split('\n').at(-1)!) as { orphanVecRowCount: number };
      };

      expect(reindexed(['--dry-run']).orphanVecRowCount).toBe(2);
      expect(await counts()).toEqual(planted);

      expect(reindexed([]).orphanVecRowCount).toBe(2);
      expect(await counts()).toEqual([{ total: 1, orphan: 0 }, { total: 0, orphan: 0 }]);
      expect(vectorSearch(dir, dbPath)).toEqual([MEMORY_ID]);
    },
    300_000,
  );

  // 내보내기에는 임베딩이 없다. 문서의 복원 절차대로 가져온 뒤 재색인한다.
  it('scripts/memory-import.ts, then reindex', async () => {
    const source = await newDb({ withMemory: true });
    const file = join(source.dir, 'export.jsonl');
    runCli(source.dir, source.dbPath, ['scripts/memory-export.ts', '--output', file]);
    const target = await newDb({ withMemory: false });

    runCli(target.dir, target.dbPath, ['scripts/memory-import.ts', '--input', file]);
    expect(vectorSearch(target.dir, target.dbPath)).toEqual([]);
    runCli(target.dir, target.dbPath, [REINDEX]);

    expect(vectorSearch(target.dir, target.dbPath)).toEqual([MEMORY_ID]);
  }, 300_000);

  // 임베딩 행이 없으면 재색인은 INSERT 트리거를, 있으면 UPSERT 의 UPDATE 트리거를 탄다.
  it.each([
    { trigger: 'insert', embedded: false },
    { trigger: 'update', embedded: true },
  ])(
    'scripts/check-and-fix-trigger.ts --fix restores the $trigger trigger that fills the vector table',
    async ({ embedded }) => {
      async function brokenDb() {
        const target = await newDb({ withMemory: true });
        if (embedded) runCli(target.dir, target.dbPath, [REINDEX]);
        const db = await initializeDatabase(target.dbPath);
        db.exec('DELETE FROM memory_item_vec_minilm');
        for (const [name, event] of [['insert', 'INSERT'], ['update', 'UPDATE']]) {
          db.exec(`DROP TRIGGER memory_embedding_vec_${name};
            CREATE TRIGGER memory_embedding_vec_${name} AFTER ${event} ON memory_embedding BEGIN SELECT 1; END;`);
        }
        closeDatabase(db);
        return target;
      }

      // 대조: --fix 없이는 재색인해도 검색에 잡히지 않는다. 심은 고장이 실제로 막고, 복구하는 것은 --fix 다.
      const control = await brokenDb();
      runCli(control.dir, control.dbPath, [REINDEX]);
      expect(vectorSearch(control.dir, control.dbPath)).toEqual([]);

      const { dir, dbPath } = await brokenDb();
      runCli(dir, dbPath, ['scripts/check-and-fix-trigger.ts', '--fix']);
      runCli(dir, dbPath, [REINDEX]);

      expect(vectorSearch(dir, dbPath)).toEqual([MEMORY_ID]);
    },
    300_000,
  );
});
