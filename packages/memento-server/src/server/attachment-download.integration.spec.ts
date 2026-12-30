/** GET /admin/attachments/:id (#1937 spec 10.7). 실제 서버, 임시 폴더의 파일 DB */
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createMementoCore } from '@memento/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupTestDatabase, type TestDatabaseContext } from './test/helpers/test-database.js';

const KEY = 'attachment-download-admin-key-0123456789';
const TOKEN = 'attachment-download-token-0123456789';
const BOUND_TOKEN = 'attachment-download-bound-0123456789';
const UNKNOWN = '22222222-2222-4222-8222-222222222222';

type Kit = typeof import('@memento/core/domains/memory/attachment/__tests__/store-test-kit.js');

let base: string;
let ctx: TestDatabaseContext | null = null;
let kit: Kit;
let port = 0;
let cookie = '';
let closeServer: (() => Promise<void>) | null = null;

beforeEach(async () => {
  base = mkdtempSync(path.join(tmpdir(), 'memento-download-'));
  mkdirSync(path.join(base, 'inbox'));
  vi.stubEnv('ADMIN_API_KEY', KEY);
  vi.stubEnv('MEMENTO_API_TOKENS', JSON.stringify([
    { id: 't', secret: TOKEN, scopes: ['tools:invoke', 'admin:destructive'] },
    { id: 'b', secret: BOUND_TOKEN, scopes: ['tools:invoke'], agent_id: 'agent-me', project_id: 'proj-a' },
  ]));
  vi.stubEnv('MEMENTO_ATTACHMENTS_ENABLED', 'true');
  vi.stubEnv('MEMENTO_ATTACHMENT_INBOX_DIR', path.join(base, 'inbox'));
  vi.stubEnv('MEMENTO_ATTACHMENT_STORE_MAX_BYTES', String(1024 * 1024 * 1024));
  vi.resetModules();
  const core = await createMementoCore({ dbPath: path.join(base, 'memory.db') });
  ctx = { db: core.db, services: core.services };
  await ctx.services.batchScheduler?.stop();
  // 기동 때의 첫 복사본 정리는 기다리지 않고 돈다. 늦게 돌면 시험이 지운 기억의 복사본을 되살리기 전에 지운다. 멈추며 끝까지 기다린다
  await ctx.services.attachmentStore?.stop();
  kit = await import('@memento/core/domains/memory/attachment/__tests__/store-test-kit.js');
  const { __test, cleanup } = await import('./http-server.js');
  __test.setTestDependencies({ database: ctx.db, serverServices: ctx.services });
  await __test.initializeServer();
  const server = __test.getServer() as http.Server;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  closeServer = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await cleanup();
  };
  const login = await fetch(`http://127.0.0.1:${port}/auth/session`, {
    method: 'POST', headers: { 'X-API-Key': KEY },
  });
  cookie = login.headers.getSetCookie()[0]!.split(';')[0]!;
});

afterEach(async () => {
  await closeServer?.();
  closeServer = null;
  await cleanupTestDatabase(ctx);
  ctx = null;
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

interface Answer { status: number; headers: http.IncomingHttpHeaders; body: Buffer }

/** fetch 는 주소의 `..` 를 먼저 풀어서 그대로 보내지 못한다 */
function request(target: string, headers: Record<string, string> = { Cookie: cookie }, method = 'GET'): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: target, method, headers: { Connection: 'close', ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

const firstId = (): string => kit.rows(ctx!.db)[0]!.id;
/** 요청마다 달라지는 머리를 뺀다 */
const steady = ({ status, headers, body }: Answer) => ({
  status,
  body: body.toString(),
  headers: Object.fromEntries(Object.entries(headers).filter(([name]) => !/^(date|x-?ratelimit|ratelimit)/.test(name))),
});

describe.skipIf(process.platform === 'win32')('GET /admin/attachments/:id', () => {
  it('로그인한 브라우저에 파일을 그대로 주고 정한 머리를 붙인다', async () => {
    const photo = Buffer.alloc(700_001, 'photo-');
    const { sha256 } = await kit.saveCopy(ctx!.db, photo);
    const got = await request(`/admin/attachments/${firstId()}`);
    expect(got.status).toBe(200);
    expect(kit.shaOf(got.body)).toBe(sha256);
    expect(got.headers).toMatchObject({
      'content-disposition': `attachment; filename="${sha256.slice(0, 12)}.png"`,
      'content-type': 'image/png',
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
      'content-length': String(photo.length),
    });
    expect(got.headers).not.toHaveProperty('etag');

    const head = await request(`/admin/attachments/${firstId()}`, { Cookie: cookie }, 'HEAD');
    expect(head).toMatchObject({ status: 200, headers: { 'content-length': String(photo.length) } });
    expect(head.body).toHaveLength(0);
  });

  it('쿠키가 없거나 API 토큰, 묶인 토큰만 있으면 401 이고 있는 id 와 없는 id 의 답이 같다', async () => {
    await kit.saveCopy(ctx!.db, 'photo');
    const callers: Array<Record<string, string>> = [
      {}, { Authorization: `Bearer ${TOKEN}` }, { 'X-API-Key': TOKEN }, { Authorization: `Bearer ${BOUND_TOKEN}` },
      { Authorization: `Bearer ${KEY}` }, { Cookie: 'memento_admin_session=forged' },
    ];
    for (const headers of callers) {
      for (const id of [firstId(), UNKNOWN]) {
        const got = await request(`/admin/attachments/${id}`, headers);
        expect(got.status, JSON.stringify(headers)).toBe(401);
        expect(got.body.toString()).not.toContain('photo');
      }
    }
  });

  it('지운 기억, 없는 id, 이상한 id, 사라진 파일은 본문과 머리가 같은 404 다', async () => {
    const { memoryId } = await kit.saveCopy(ctx!.db, 'photo');
    const forgotten = firstId();
    kit.forget(ctx!.db, memoryId);
    const gone = await kit.saveCopy(ctx!.db, 'other');
    const goneId = kit.rows(ctx!.db).find((r) => r.sha256 === gone.sha256)!.id;
    rmSync(gone.file);

    const expected = steady(await request(`/admin/attachments/${UNKNOWN}`));
    expect(expected).toMatchObject({ status: 404, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
    const odd = [forgotten, goneId, '', 'x', '%zz', '%00', '../../memory.db', '..%2F..%2Fmemory.db', `${goneId}/more`, `${goneId}%0A`, 'a'.repeat(4000)];
    for (const id of odd) expect(steady(await request(`/admin/attachments/${id}`)), id).toEqual(expected);
    expect(steady(await request('/admin/attachments'))).toEqual(expected);
  });

  it('받는 폴더와 겹쳐 열지 않은 파일은 503 이다', async () => {
    const { root } = await kit.saveCopy(ctx!.db, 'photo');
    const { mementoConfig } = await import('@memento/core/shared/config/index.js');
    mementoConfig.attachmentInboxDir = root;
    const got = await request(`/admin/attachments/${firstId()}`);
    expect(got.status).toBe(503);
    expect(got.headers['cache-control']).toBe('no-store');
    expect(got.body.toString()).not.toContain(base);
  });

  it.skipIf(process.platform !== 'linux')('받다가 끊거나 머리만 물어도 연 파일을 닫는다', async () => {
    const { file } = await kit.saveCopy(ctx!.db, Buffer.alloc(40 * 1024 * 1024, 'x'));
    const openCount = (): number =>
      readdirSync('/proc/self/fd').filter((fd) => {
        try {
          return readlinkSync(`/proc/self/fd/${fd}`) === file;
        } catch {
          return false;
        }
      }).length;
    await new Promise<void>((resolve, reject) => {
      const req = http.get({ hostname: '127.0.0.1', port, path: `/admin/attachments/${firstId()}`, headers: { Cookie: cookie } }, (res) => {
        res.once('data', () => {
          res.pause();
          expect(openCount()).toBe(1);
          req.destroy();
          resolve();
        });
      });
      req.on('error', reject);
    });
    await vi.waitFor(() => expect(openCount()).toBe(0));
    await request(`/admin/attachments/${firstId()}`, { Cookie: cookie }, 'HEAD');
    await vi.waitFor(() => expect(openCount()).toBe(0));
  });

  describe('기억 상세와 되살리기', () => {
    const originOf = (memoryId: string, entries: object[]) =>
      ctx!.db.prepare('UPDATE memory_item SET origin_source = ? WHERE id = ?').run(JSON.stringify({ attachments: entries }), memoryId);
    const entry = (name: string, bytes: string, extra: object = {}) =>
      ({ kind: 'image', path: name, sha256: kit.shaOf(bytes), size_bytes: Buffer.byteLength(bytes), ...extra });
    const detail = async (memoryId: string) => JSON.parse((await request(`/admin/memory/items/${memoryId}`)).body.toString()).memory;
    const undelete = async (memoryId: string) =>
      JSON.parse((await request(`/admin/forgetting/soft-deleted/${memoryId}/undelete`, { Cookie: cookie }, 'POST')).body.toString());

    it('상세가 첨부마다 상태와 내려받는 주소를 싣고 절대 경로는 싣지 않는다', async () => {
      const { memoryId, file, sha256 } = await kit.saveCopy(ctx!.db, 'photo');
      originOf(memoryId, [entry('trip/a.png', 'photo', { stored: true }), entry('b.png', 'never kept')]);
      const memory = await detail(memoryId);
      expect(memory.attachments).toEqual([
        { index: 1, kind: 'image', path: 'trip/a.png', copy: { state: 'stored', download: `/admin/attachments/${firstId()}` } },
        { index: 2, kind: 'image', path: 'b.png', copy: { state: 'not_stored' } },
      ]);
      expect(JSON.stringify(memory)).not.toContain(base);
      expect(kit.shaOf((await request(memory.attachments[0].copy.download)).body)).toBe(sha256);

      rmSync(file);
      expect((await detail(memoryId)).attachments[0].copy).toEqual({ state: 'missing' });
    });

    it.skipIf(process.getuid?.() === 0)('보관 폴더를 읽지 못해도 상세에 첨부를 남기고 copy 칸만 뺀다. 되살리기는 지워졌다고 하지 않는다', async () => {
      const { memoryId, file } = await kit.saveCopy(ctx!.db, 'photo');
      originOf(memoryId, [entry('a.png', 'photo', { stored: true }), entry('b.png', 'never kept')]);
      const shard = path.dirname(file);
      chmodSync(shard, 0o000);
      try {
        expect((await detail(memoryId)).attachments).toEqual([
          { index: 1, kind: 'image', path: 'a.png' },
          { index: 2, kind: 'image', path: 'b.png', copy: { state: 'not_stored' } },
        ]);
        kit.forget(ctx!.db, memoryId);
        const restored = await undelete(memoryId);
        expect(restored).toMatchObject({ ok: true });
        expect(restored).not.toHaveProperty('copy_missing');
      } finally {
        chmodSync(shard, 0o700);
      }
    });

    it.skipIf(process.getuid?.() === 0)('읽기 권한이 없는 복사본은 상세에서 상태를 모르는 첨부이고 내려받기는 503 이다', async () => {
      const { memoryId, file } = await kit.saveCopy(ctx!.db, 'photo');
      originOf(memoryId, [entry('a.png', 'photo', { stored: true })]);
      chmodSync(file, 0o000);
      expect((await detail(memoryId)).attachments).toEqual([{ index: 1, kind: 'image', path: 'a.png' }]);
      expect((await request(`/admin/attachments/${firstId()}`)).status).toBe(503);
    });

    it('보관한 적 없는 설치의 상세와 첨부 없는 기억의 상세에는 첨부 칸이 없다', async () => {
      const { memoryId } = await kit.saveCopy(ctx!.db, 'photo');
      expect(await detail(memoryId)).not.toHaveProperty('attachments');
      const { mementoConfig } = await import('@memento/core/shared/config/index.js');
      mementoConfig.attachmentStoreMaxBytes = 0;
      originOf(memoryId, [entry('b.png', 'never kept')]);
      expect(await detail(memoryId)).not.toHaveProperty('attachments');
    });

    it('되살린 기억의 복사본이 지워졌을 때만 copy_missing 을 알린다', async () => {
      const { memoryId, file } = await kit.saveCopy(ctx!.db, 'photo');
      originOf(memoryId, [entry('a.png', 'photo', { stored: true })]);
      kit.forget(ctx!.db, memoryId);
      expect(await undelete(memoryId)).not.toHaveProperty('copy_missing');
      expect((await request(`/admin/attachments/${firstId()}`)).status).toBe(200);

      kit.forget(ctx!.db, memoryId);
      rmSync(file);
      expect(await undelete(memoryId)).toMatchObject({ ok: true, copy_missing: true });
    });
  });
});
