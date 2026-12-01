/**
 * #1903 — npm 1.30.0-c 가 기억을 담아 만든 DB 로 stdio 서버를 기본 env(NODE_ENV=production,
 * MEMENTO_DB_PRECHECK_OK 없음)에서 띄우면 끝까지 올리고, 옛 기억 recall 과 core 저장이 된다.
 * fixture 출처는 tests/upgrade-production-path.spec.ts 머리말에 있다. 서버는 빌드된 @memento/core 를 쓴다.
 */
import { spawn } from 'node:child_process';
import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const FIXTURE = resolve(import.meta.dirname, '../../../../tests/fixtures/upgrade-db/seeded-by-1.30.0-c.db.gz');
const STDIO_SERVER = resolve(import.meta.dirname, 'index.ts');
const TSX = import.meta.resolve('tsx');

type RpcMessage = { id?: number; result?: { content?: Array<{ text: string }>; isError?: boolean }; error?: unknown };

describe('stdio server on an old npm DB with default env (#1903)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'memento-1903-stdio-'));
    mkdirSync(join(dir, 'home'));
    mkdirSync(join(dir, 'data'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('upgrades the DB, recalls the old memories and saves a core memory', async () => {
    const dbPath = join(dir, 'data', 'memory.db');
    writeFileSync(dbPath, gunzipSync(readFileSync(FIXTURE)));
    const child = spawn(process.execPath, ['--import', TSX, STDIO_SERVER], {
      cwd: dir,
      env: { PATH: process.env.PATH ?? '', HOME: join(dir, 'home'), DB_PATH: dbPath, NODE_ENV: 'production', EMBEDDING_PROVIDER: 'tfidf' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    const pending = new Map<number, { resolve: (m: RpcMessage) => void; reject: (e: Error) => void }>();
    const exited = new Promise<void>((done) =>
      child.once('exit', (code) => {
        for (const waiter of pending.values()) waiter.reject(new Error(`server exited (${code}) before replying:\n${stderr.slice(-2000)}`));
        pending.clear();
        done();
      }),
    );
    let buffer = '';
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
        const line = buffer.slice(0, i).trim();
        buffer = buffer.slice(i + 1);
        if (!line.startsWith('{')) continue;
        const message = JSON.parse(line) as RpcMessage;
        if (message.id === undefined) continue;
        pending.get(message.id)?.resolve(message);
        pending.delete(message.id);
      }
    });
    let nextId = 1;
    const rpc = (method: string, params: unknown) =>
      new Promise<RpcMessage>((resolveCall, rejectCall) => {
        if (child.exitCode !== null) {
          rejectCall(new Error(`server already exited (${child.exitCode}):\n${stderr.slice(-2000)}`));
          return;
        }
        const id = nextId++;
        pending.set(id, { resolve: resolveCall, reject: rejectCall });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    const call = async (name: string, args: Record<string, unknown>) => {
      const response = await rpc('tools/call', { name, arguments: args });
      expect(response.error, JSON.stringify(response.error)).toBeUndefined();
      expect(response.result?.isError, JSON.stringify(response.result)).toBeFalsy();
      return (response.result?.content ?? []).map((c) => c.text).join('\n');
    };

    try {
      await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'upgrade-1903', version: '0' } });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

      expect(await call('recall', { query: '노란 우산', type: 'semantic' })).toContain('노란 우산');
      await call('remember', { type: 'core', key: 'upgrade-1903', value: '합성 값 1903' });
      expect(await call('recall', { type: 'core', key: 'upgrade-1903' })).toContain('합성 값 1903');
    } finally {
      if (child.exitCode === null) child.kill('SIGTERM');
      await exited;
    }

    const db = new Database(dbPath, { readonly: true });
    try {
      expect(db.prepare("SELECT COUNT(*) AS n FROM memory_embedding WHERE typeof(embedding) = 'text'").get()).toEqual({ n: 0 });
      expect(db.prepare('SELECT COUNT(*) AS n FROM memory_item').get()).toEqual({ n: 3 });
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
    } finally {
      db.close();
    }
  }, 180_000);
});
