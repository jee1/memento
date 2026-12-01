/**
 * #1903 — 옛 npm 릴리스가 기억을 담아 만든 DB 를 발행본 진입점(postinstall 초기화, stdio 서버)으로
 * 기본 env(NODE_ENV=production, MEMENTO_DB_PRECHECK_OK 없음)에서 끝까지 올린다.
 *
 * vitest 는 NODE_ENV=test 라 043 의 사전 확인 가드를 건너뛴다. #1884, #1885 의 시험은 그 상태에
 * MEMENTO_DB_PRECHECK_OK=1 까지 켜고 돌아 가드를 한 번도 만나지 않았다. 그래서 여기서는 서브프로세스로 띄운다.
 *
 * fixture (tests/fixtures/upgrade-db):
 * - seeded-by-<버전>.db.gz: 빈 HOME 에 `npm install memento-mcp-server@<버전>` 을 하고, 그 버전의
 *   `dist/server/index.js` 를 stdio MCP 로 띄워 합성 문장 remember 3건(semantic 2, episodic 1)을 넣은 DB.
 *   임베딩은 옛 형식(JSON TEXT) 3건이다.
 * - stuck-at-42-from-1.30.0-c.db.gz: 위 1.30.0-c DB 를 2.3.13 과 같은 코드로 기동해 v43 가드에서 멈춘 DB(스키마 42.0).
 */
import { spawn, spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MigrationDetector } from '../packages/memento-core/src/infrastructure/database/sqlite/migration/migration-detector.js';

const REPO = resolve(import.meta.dirname, '..');
const FIXTURES = join(import.meta.dirname, 'fixtures/upgrade-db');
const TSX = import.meta.resolve('tsx');
const CORE_ENTRY = join(REPO, 'packages/memento-core/src/index.ts');
const POSTINSTALL = join(REPO, 'scripts/lib/postinstall-db-init.js');
const STDIO_SERVER = join(REPO, 'packages/memento-server/src/server/index.ts');

type Probe = { schema: number; items: number; textEmbeddings: number; integrity: string };

function probe(path: string): Probe {
  const db = new Database(path, { readonly: true });
  try {
    const one = <T>(sql: string) => Object.values(db.prepare(sql).get() as Record<string, T>)[0] as T;
    return {
      schema: one<number>('SELECT MAX(CAST(version AS REAL)) FROM memento_schema_version'),
      items: one<number>('SELECT COUNT(*) FROM memory_item'),
      textEmbeddings: one<number>("SELECT COUNT(*) FROM memory_embedding WHERE typeof(embedding) = 'text'"),
      integrity: one<string>('PRAGMA integrity_check'),
    };
  } finally {
    db.close();
  }
}

describe('upgrade an old npm DB through the published entry points with default env (#1903)', () => {
  let dir: string;
  let dbPath: string;
  let newest: number;

  const env = () => ({
    PATH: process.env.PATH ?? '',
    HOME: join(dir, 'home'),
    DB_PATH: dbPath,
    NODE_ENV: 'production',
    EMBEDDING_PROVIDER: 'tfidf',
  });

  function restore(fixture: string): void {
    writeFileSync(dbPath, gunzipSync(readFileSync(join(FIXTURES, `${fixture}.db.gz`))));
  }

  function runPostinstall() {
    const script = `
      const { runPostinstallDbInit } = await import(${JSON.stringify(POSTINSTALL)});
      const ran = await runPostinstallDbInit({ dbPath: process.env.DB_PATH, loadCore: () => import(${JSON.stringify(CORE_ENTRY)}) });
      console.log('POSTINSTALL_RAN=' + ran);
      process.exit(0);`;
    return spawnSync(process.execPath, ['--import', TSX, '--input-type=module', '-e', script], {
      cwd: dir,
      env: env(),
      encoding: 'utf8',
      timeout: 120_000,
    });
  }

  beforeAll(async () => {
    newest = (await new MigrationDetector().detectAllMigrations())
      .map(({ migration }) => Number(migration.version))
      .reduce((max, v) => Math.max(max, v), 0);
  });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'memento-1903-'));
    mkdirSync(join(dir, 'home'));
    mkdirSync(join(dir, 'data'));
    dbPath = join(dir, 'data', 'memory.db');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it.each(['seeded-by-1.29.0-c', 'seeded-by-1.30.0-c', 'stuck-at-42-from-1.30.0-c'])(
    'postinstall initialization upgrades %s to the newest schema and keeps its memories',
    (fixture) => {
      restore(fixture);

      const result = runPostinstall();

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('POSTINSTALL_RAN=true');
      expect(probe(dbPath)).toEqual({ schema: newest, items: 3, textEmbeddings: 0, integrity: 'ok' });
      expect(readdirSync(join(dir, 'data', 'backups')).some((f) => f.startsWith('memory-backup-'))).toBe(true);
    },
    180_000,
  );

  it('stops before any migration and leaves the schema as it was when the pre-migration backup fails', () => {
    restore('seeded-by-1.30.0-c');
    writeFileSync(join(dir, 'data', 'backups'), 'not a directory');

    const result = runPostinstall();

    expect(result.status).not.toBe(0);
    expect(probe(dbPath)).toMatchObject({ schema: 41, items: 3, textEmbeddings: 3, integrity: 'ok' });
  }, 180_000);

  it('serves recall of old memories and core save from the stdio server after upgrading a 1.30.0-c DB', async () => {
    restore('seeded-by-1.30.0-c');
    const child = spawn(process.execPath, ['--import', TSX, STDIO_SERVER], { cwd: dir, env: env(), stdio: ['pipe', 'pipe', 'pipe'] });
    const pending = new Map<number, (message: { result?: { content?: Array<{ text: string }>; isError?: boolean }; error?: unknown }) => void>();
    let buffer = '';
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
        const line = buffer.slice(0, i).trim();
        buffer = buffer.slice(i + 1);
        if (!line.startsWith('{')) continue;
        const message = JSON.parse(line) as { id?: number };
        if (message.id !== undefined) pending.get(message.id)?.(message as never);
      }
    });
    let nextId = 1;
    const rpc = (method: string, params: unknown) =>
      new Promise<{ result?: { content?: Array<{ text: string }>; isError?: boolean }; error?: unknown }>((resolveCall) => {
        const id = nextId++;
        pending.set(id, resolveCall);
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    const call = async (name: string, args: Record<string, unknown>) => {
      const response = await rpc('tools/call', { name, arguments: args });
      expect(response.error, JSON.stringify(response.error)).toBeUndefined();
      expect(response.result?.isError).toBeFalsy();
      return (response.result?.content ?? []).map((c) => c.text).join('\n');
    };

    try {
      await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'upgrade-1903', version: '0' } });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

      expect(await call('recall', { query: '노란 우산', type: 'semantic' })).toContain('노란 우산');
      await call('remember', { type: 'core', key: 'upgrade-1903', value: '합성 값 1903' });
      expect(await call('recall', { type: 'core', key: 'upgrade-1903' })).toContain('합성 값 1903');
    } finally {
      child.kill('SIGTERM');
      await new Promise((done) => child.once('exit', done));
    }

    expect(probe(dbPath)).toMatchObject({ schema: newest, items: 3, textEmbeddings: 0, integrity: 'ok' });
  }, 180_000);
});
