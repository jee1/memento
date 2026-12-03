/**
 * #1913 — stdio 서버는 DB 무결성 사전 검사(quick_check)를 다른 스레드에서 돌린다.
 * 검사가 끝나기 전에 DB 를 열지 않는다는 순서 보장은 core 의 init-offthread-order.spec.ts 가 지연 가능한 검사로 고정한다.
 * 여기서는 서버 전체를 띄워, initialize 와 같이 보낸 쓰기가 정상 DB 에서는 처리되고
 * 손상 DB 에서는 거절되며 원본이 바뀌지 않는지 본다.
 */
import { spawn } from 'node:child_process';
import Database from 'better-sqlite3';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const FIXTURE = resolve(import.meta.dirname, '../../../../tests/fixtures/upgrade-db/seeded-by-1.30.0-c.db.gz');
const STDIO_SERVER = resolve(import.meta.dirname, 'index.ts');
const TSX = import.meta.resolve('tsx');

type RpcMessage = { id?: number; result?: { content?: Array<{ text: string }>; isError?: boolean }; error?: unknown };

function startStdioServer(dir: string, dbPath: string, extraEnv: Record<string, string> = {}) {
  const child = spawn(process.execPath, ['--import', TSX, STDIO_SERVER], {
    cwd: dir,
    env: { PATH: process.env.PATH ?? '', HOME: join(dir, 'home'), DB_PATH: dbPath, NODE_ENV: 'production', EMBEDDING_PROVIDER: 'tfidf', ...extraEnv },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map<number, (m: RpcMessage) => void>();
  // 서버가 죽으면 기다리던 호출은 응답 대신 exited 표시를 받는다(시간 제한까지 매달리지 않게)
  const exited = new Promise<void>((done) => child.once('exit', (code) => {
    for (const resolveCall of pending.values()) resolveCall({ error: { exited: code } });
    pending.clear();
    done();
  }));
  let buffer = '';
  child.stdout.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
      const line = buffer.slice(0, i).trim();
      buffer = buffer.slice(i + 1);
      if (!line.startsWith('{')) continue;
      const message = JSON.parse(line) as RpcMessage;
      if (message.id !== undefined) pending.get(message.id)?.(message);
    }
  });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
  const waitForStderr = async (text: string) => {
    for (let waited = 0; !stderr.includes(text); waited += 50) {
      if (waited > 60_000 || child.exitCode !== null) throw new Error(`stderr never showed ${text}:\n${stderr.slice(-2000)}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  let nextId = 1;
  const rpc = (method: string, params: unknown) =>
    new Promise<RpcMessage>((resolveCall) => {
      if (child.exitCode !== null) return resolveCall({ error: { exited: child.exitCode } });
      const id = nextId++;
      pending.set(id, resolveCall);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  const stop = async () => {
    if (child.exitCode === null) child.kill('SIGTERM');
    await exited;
  };
  return { rpc, stop, waitForStderr };
}

const INITIALIZE = { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'startup-1913', version: '0' } };
const WRITE = { name: 'remember', arguments: { type: 'core', key: 'startup-1913', value: '검사 뒤에 저장된 값 1913' } };

describe('stdio server startup integrity check (#1913)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'memento-1913-stdio-'));
    mkdirSync(join(dir, 'home'));
    mkdirSync(join(dir, 'data'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('answers initialize and processes a write sent together with it on a healthy DB', async () => {
    const dbPath = join(dir, 'data', 'memory.db');
    writeFileSync(dbPath, gunzipSync(readFileSync(FIXTURE)));
    const server = startStdioServer(dir, dbPath);

    try {
      const [init, write] = await Promise.all([server.rpc('initialize', INITIALIZE), server.rpc('tools/call', WRITE)]);
      expect(init.result).toBeDefined();
      expect(write.error, JSON.stringify(write.error)).toBeUndefined();
      expect(write.result?.isError, JSON.stringify(write.result)).toBeFalsy();

      const read = await server.rpc('tools/call', { name: 'recall', arguments: { type: 'core', key: 'startup-1913' } });
      expect(JSON.stringify(read.result)).toContain('검사 뒤에 저장된 값 1913');
    } finally {
      await server.stop();
    }

    const db = new Database(dbPath, { readonly: true });
    try {
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
    } finally {
      db.close();
    }
  }, 180_000);

  it('still answers initialize on a corrupted DB, refuses the write and leaves the DB file untouched', async () => {
    const dbPath = join(dir, 'data', 'memory.db');
    const healthy = gunzipSync(readFileSync(FIXTURE));
    const broken = healthy.subarray(0, Math.floor(healthy.length / 2));
    writeFileSync(dbPath, broken);
    const server = startStdioServer(dir, dbPath);

    try {
      const [init, write] = await Promise.all([server.rpc('initialize', INITIALIZE), server.rpc('tools/call', WRITE)]);
      expect(init.result).toBeDefined();
      expect(JSON.stringify(write)).toContain('데이터베이스 무결성 사전 검사 실패');
    } finally {
      await server.stop();
    }

    expect(readFileSync(dbPath).equals(broken)).toBe(true);
    // 읽기 전용 검사 연결이 WAL 모드 DB 에 빈 -wal 을 만들 수는 있어도 내용은 쓰지 않는다
    expect(existsSync(`${dbPath}-wal`) ? statSync(`${dbPath}-wal`).size : 0).toBe(0);
    expect(existsSync(join(dir, 'data', 'quarantine'))).toBe(true);
  }, 180_000);

  it('returns an error to tool calls instead of waiting forever when the check runs out of time', async () => {
    const dbPath = join(dir, 'data', 'memory.db');
    const original = gunzipSync(readFileSync(FIXTURE));
    writeFileSync(dbPath, original);
    const server = startStdioServer(dir, dbPath, { MEMENTO_DB_PRECHECK_TIMEOUT_MS: '1' });

    try {
      // 실패가 호출보다 먼저 나도 서버가 살아서 호출마다 오류를 돌려줘야 한다
      await server.waitForStderr('timed out');
      const init = await server.rpc('initialize', INITIALIZE);
      expect(init.result).toBeDefined();
      const write = await server.rpc('tools/call', WRITE);
      expect(JSON.stringify(write)).toContain('초 안에 끝나지 않아');
      const again = await server.rpc('tools/call', { name: 'recall', arguments: { query: 'x', type: 'semantic' } });
      expect(JSON.stringify(again)).toContain('초 안에 끝나지 않아');
    } finally {
      await server.stop();
    }

    expect(readFileSync(dbPath).equals(original)).toBe(true);
    expect(existsSync(join(dir, 'data', 'quarantine'))).toBe(false);
  }, 180_000);
});
