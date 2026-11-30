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
const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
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
  };
  delete env.MEMENTO_CONFIG_DIR;
  // cwd 는 저장소 루트다. -e 로 넘긴 모듈과 스크립트가 같은 node_modules 를 본다. 쓰기는 DB_PATH 와 HOME 으로만 간다.
  return spawnSync(process.execPath, ['--import', tsx, ...args], { cwd: repoRoot, env, encoding: 'utf8', timeout: 120_000 });
}

function runCli(dir: string, dbPath: string, [file, ...args]: readonly string[]): void {
  const child = node(dir, dbPath, [join(repoRoot, file!), ...args]);
  expect(child.status, `${file}\n${child.stdout}${child.stderr}`).toBe(0);
}

/** 서버가 쓰는 검색 경로(MemoryEmbeddingService.searchBySimilarity)가 돌려주는 기억 id. */
function vectorSearch(dir: string, dbPath: string): string[] {
  const code = `
    const core = await import(${JSON.stringify(coreDist)});
    const db = await core.openReadonlyDatabase(process.env.DB_PATH);
    (await import('sqlite-vec')).load(db);
    const outcome = await new core.MemoryEmbeddingService().searchBySimilarity(db, ${JSON.stringify(TEXT)}, { limit: 5 });
    db.close();
    process.stdout.write('\\nRESULT ' + JSON.stringify(outcome.results.map((r) => r.id)) + '\\n', () => process.exit(0));
  `;
  const child = node(dir, dbPath, ['--input-type=module', '-e', code]);
  const found = /^RESULT (.*)$/m.exec(child.stdout);
  const output = `${child.stdout}${child.stderr}`;
  expect(found, output).not.toBeNull();
  // 검색은 실패해도 빈 결과를 돌려준다. 빈 결과를 기대하는 단언이 그 실패로 통과하지 않게 한다.
  expect(output).not.toContain('벡터 검색 실패');
  return JSON.parse(found![1]!) as string[];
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

  it('scripts/check-and-fix-trigger.ts --fix restores triggers that fill the vector table', async () => {
    const { dir, dbPath } = await newDb({ withMemory: true });
    const db = await initializeDatabase(dbPath);
    for (const [name, event] of [['insert', 'INSERT'], ['update', 'UPDATE']]) {
      db.exec(`DROP TRIGGER memory_embedding_vec_${name};
        CREATE TRIGGER memory_embedding_vec_${name} AFTER ${event} ON memory_embedding BEGIN SELECT 1; END;`);
    }
    // initializeDatabase 는 열 때 트리거를 고칠 수 있어 여기서 닫고, CLI 가 처음으로 다시 연다.
    closeDatabase(db);

    runCli(dir, dbPath, ['scripts/check-and-fix-trigger.ts', '--fix']);
    runCli(dir, dbPath, [REINDEX]);

    expect(vectorSearch(dir, dbPath)).toEqual([MEMORY_ID]);
  }, 300_000);
});
