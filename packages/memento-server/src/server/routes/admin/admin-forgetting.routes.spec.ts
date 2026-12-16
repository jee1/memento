import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type Database from 'better-sqlite3';
import { cleanupTestDatabase, createTestMemory, setupTestDatabase } from '@memento/core/test/helpers/test-database.js';
import { hardDeleteMemoryItem, softDeleteMemoryItem } from '@memento/core/domains/forgetting/index.js';
import { createSessionStore } from '../../auth/session-store.js';
import {
  createSessionAuthMiddleware,
  DASHBOARD_SESSION_COOKIE_NAME,
} from '../../middleware/session-auth.middleware.js';
import { registerAdminForgettingRoutes } from './admin-forgetting.routes.js';

describe('admin soft-deleted memory routes (#2004)', () => {
  let db: Database.Database;
  let server: Server;
  let baseUrl: string;
  let sessionId: string;

  beforeEach(async () => {
    db = await setupTestDatabase();
    const store = createSessionStore({ idleTtlMs: 60_000, absoluteTtlMs: 60_000 });
    sessionId = store.create().sessionId;
    const app = express();
    app.use(express.json());
    const router = express.Router();
    registerAdminForgettingRoutes(router, db, null);
    app.use('/admin', createSessionAuthMiddleware({ store, cookieName: DASHBOARD_SESSION_COOKIE_NAME }), router);
    server = await new Promise<Server>((resolve) => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/admin`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    await cleanupTestDatabase(db);
  });

  const request = (method: 'GET' | 'POST', path: string, withSession = true) =>
    fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        Connection: 'close',
        ...(withSession ? { Cookie: `${DASHBOARD_SESSION_COOKIE_NAME}=${sessionId}` } : {}),
      },
    });

  it('mem_<UUID> 꼴 id 의 기억도 되살린다', async () => {
    const memoryId = 'mem_3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b';
    db.prepare("INSERT INTO memory_item (id, type, content) VALUES (?, 'semantic', 'uuid suffix')").run(memoryId);
    softDeleteMemoryItem(db, memoryId, { reason: 'test', policy: 'test' });

    expect((await request('POST', `/forgetting/soft-deleted/${memoryId}/undelete`)).status).toBe(200);
    expect(db.prepare('SELECT is_deleted FROM memory_item WHERE id = ?').get(memoryId)).toEqual({ is_deleted: 0 });
  });

  it('세션 없이는 목록과 되살리기를 막는다', async () => {
    const memoryId = createTestMemory(db, { content: 'guarded', type: 'semantic' });
    softDeleteMemoryItem(db, memoryId, { reason: 'test', policy: 'test' });

    expect((await request('GET', '/forgetting/soft-deleted', false)).status).toBe(401);
    expect((await request('POST', `/forgetting/soft-deleted/${memoryId}/undelete`, false)).status).toBe(401);
    expect(db.prepare('SELECT is_deleted FROM memory_item WHERE id = ?').get(memoryId)).toEqual({ is_deleted: 1 });
  });

  it('소프트 삭제 목록을 쪽으로 돌려주고 잘못된 쪽 값은 400', async () => {
    const memoryId = createTestMemory(db, { content: 'listed', type: 'episodic' });
    softDeleteMemoryItem(db, memoryId, { reason: '사용되지 않음', policy: 'forgetting-policy-default', forgetScore: 0.8 });

    const res = await request('GET', '/forgetting/soft-deleted?limit=10');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      limit: 10,
      offset: 0,
      total: 1,
      grace_period_days: 30,
      items: [{ id: memoryId, type: 'episodic', delete_reason: '사용되지 않음', forget_score: 0.8 }],
    });
    expect((await request('GET', '/forgetting/soft-deleted?limit=0')).status).toBe(400);
    expect((await request('GET', '/forgetting/soft-deleted?limit=201')).status).toBe(400);
    expect((await request('GET', '/forgetting/soft-deleted?offset=-1')).status).toBe(400);
  });

  it('되살리기와 거절 사유별 상태 코드', async () => {
    const deleted = createTestMemory(db, { content: 'to undelete', type: 'semantic' });
    const live = createTestMemory(db, { content: 'alive', type: 'semantic' });
    const purged = createTestMemory(db, { content: 'gone', type: 'semantic' });
    softDeleteMemoryItem(db, deleted, { reason: 'test', policy: 'test' });
    softDeleteMemoryItem(db, purged, { reason: 'test', policy: 'test' });
    hardDeleteMemoryItem(db, purged, { reason: 'soft_delete_grace_period_expired', policy: 'test' });

    const ok = await request('POST', `/forgetting/soft-deleted/${deleted}/undelete`);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true, kind: 'undeleted', memory_id: deleted, reindex: null });
    expect(db.prepare('SELECT is_deleted FROM memory_item WHERE id = ?').get(deleted)).toEqual({ is_deleted: 0 });

    const again = await request('POST', `/forgetting/soft-deleted/${deleted}/undelete`);
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: 'Undelete rejected', code: 'not_deleted' });
    expect((await request('POST', `/forgetting/soft-deleted/${live}/undelete`)).status).toBe(409);

    const gone = await request('POST', `/forgetting/soft-deleted/${purged}/undelete`);
    expect(gone.status).toBe(410);
    expect(await gone.json()).toEqual({ error: 'Undelete rejected', code: 'purged' });

    expect((await request('POST', '/forgetting/soft-deleted/mem_missing_2004/undelete')).status).toBe(404);
    expect((await request('POST', `/forgetting/soft-deleted/${encodeURIComponent("x' OR 1=1")}/undelete`)).status).toBe(400);
  });
});
