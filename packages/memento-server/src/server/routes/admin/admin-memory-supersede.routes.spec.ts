import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { mementoConfig } from '@memento/core';
import {
  closeSupersedeTestDb,
  createSupersedeTestDb,
  insertSeedMemory,
  isoDaysAgo,
} from '@memento/core/domains/memory/supersede/__tests__/supersede-test-support.js';
import { createSessionStore } from '../../auth/session-store.js';
import {
  createSessionAuthMiddleware,
  DASHBOARD_SESSION_COOKIE_NAME,
} from '../../middleware/session-auth.middleware.js';
import { registerAdminMemorySupersedeRoutes } from './admin-memory-supersede.routes.js';
import { parseAutoAppliedQuery, parseSupersedeCandidateListQuery } from './admin-memory-supersede.routes.js';

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

describe('admin supersede approval routes (#1551)', () => {
  let db: Database.Database;
  let server: Server;
  let baseUrl: string;
  let candidateId: string;
  let previousFlag: boolean;
  let sessionId: string;

  beforeEach(async () => {
    previousFlag = mementoConfig.supersedeApplyEnabled;
    db = await createSupersedeTestDb();
    insertSeedMemory(db, { id: 'mem_A', content: 'A 본문', createdAt: isoDaysAgo(20) });
    insertSeedMemory(db, { id: 'mem_B', content: 'B 본문', createdAt: isoDaysAgo(10) });
    candidateId = randomUUID();
    db.prepare(
      `INSERT INTO memory_supersede_candidate (
         id, old_memory_id, new_memory_id, owner_id, project_id, privacy_scope, memory_type, verdict,
         rationale, evidence_quote, old_content_sha256, new_content_sha256, provider, model,
         prompt_version, input_hash, llm_logical_request_id, created_at
       ) VALUES (?, 'mem_A', 'mem_B', NULL, NULL, 'private', 'semantic', 'confirmed', '근거', NULL, ?, ?,
                 'gemini', 'm', 'v', ?, NULL, '2026-11-01T00:00:00.000Z')`,
    ).run(candidateId, sha256('A 본문'), sha256('B 본문'), candidateId);

    const store = createSessionStore({ idleTtlMs: 60_000, absoluteTtlMs: 60_000 });
    sessionId = store.create().sessionId;
    const app = express();
    app.use(express.json());
    const router = express.Router();
    registerAdminMemorySupersedeRoutes(router, db);
    app.use('/admin', createSessionAuthMiddleware({ store, cookieName: DASHBOARD_SESSION_COOKIE_NAME }), router);
    app.use('/no-session', router);
    server = await new Promise<Server>((resolve) => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/admin`;
  });

  afterEach(async () => {
    mementoConfig.supersedeApplyEnabled = previousFlag;
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    closeSupersedeTestDb(db);
  });

  const post = (path: string, body: unknown, prefix = baseUrl) =>
    fetch(`${prefix}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Connection: 'close',
        Cookie: `${DASHBOARD_SESSION_COOKIE_NAME}=${sessionId}`,
      },
      body: JSON.stringify(body),
    });

  const get = (path: string, prefix = baseUrl) =>
    fetch(`${prefix}${path}`, {
      method: 'GET',
      headers: {
        Connection: 'close',
        Cookie: `${DASHBOARD_SESSION_COOKIE_NAME}=${sessionId}`,
      },
    });

  const eventActors = () =>
    (db.prepare('SELECT actor FROM memory_supersede_event ORDER BY rowid').all() as Array<{ actor: string }>).map(
      (row) => row.actor,
    );

  const pointer = () =>
    (db.prepare("SELECT superseded_by FROM memory_item WHERE id = 'mem_A'").get() as { superseded_by: string | null })
      .superseded_by;

  it('refuses both routes and writes nothing while SUPERSEDE_APPLY_ENABLED is off', async () => {
    mementoConfig.supersedeApplyEnabled = false;

    const apply = await post(`/memory/supersede-candidates/${candidateId}/apply`, {});
    const restore = await post('/memory/items/mem_A/supersede/restore', { expected_new_memory_id: 'mem_B' });

    expect([apply.status, restore.status]).toEqual([403, 403]);
    expect(await apply.json()).toMatchObject({ code: 'SUPERSEDE_APPLY_DISABLED' });
    expect(pointer()).toBeNull();
    expect(db.prepare('SELECT COUNT(*) AS n FROM memory_supersede_event').get()).toEqual({ n: 0 });
  });

  it('records the dashboard session as actor and ignores a self-reported one', async () => {
    mementoConfig.supersedeApplyEnabled = true;
    const sessionActor = `session:${sha256(sessionId).slice(0, 16)}`;

    const applied = await post(`/memory/supersede-candidates/${candidateId}/apply`, { actor: 'spoofed', reason: '확인' });
    expect(applied.status).toBe(200);
    expect(await applied.json()).toMatchObject({ ok: true, outcome: { kind: 'applied' } });
    expect(pointer()).toBe('mem_B');

    const stale = await post('/memory/items/mem_A/supersede/restore', { expected_new_memory_id: 'mem_C' });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: 'pointer_changed' });

    const restored = await post('/memory/items/mem_A/supersede/restore', { actor: 'spoofed', expected_new_memory_id: 'mem_B' });
    expect(restored.status).toBe(200);
    expect(pointer()).toBeNull();
    expect(eventActors()).toEqual([sessionActor, sessionActor]);
  });

  it('records the restore reason on the event and warns when it is missing (#1944)', async () => {
    mementoConfig.supersedeApplyEnabled = true;
    const reasons = () =>
      (db.prepare("SELECT reason FROM memory_supersede_event WHERE action = 'restored' ORDER BY rowid").all() as Array<{ reason: string | null }>).map(
        (row) => row.reason,
      );
    const restoreWith = async (body: Record<string, unknown>) => {
      expect((await post(`/memory/supersede-candidates/${candidateId}/apply`, { reason: '확인' })).status).toBe(200);
      return post('/memory/items/mem_A/supersede/restore', { expected_new_memory_id: 'mem_B', ...body });
    };

    const withReason = await restoreWith({ reason: '  오판정: 서로 다른 일  ' });
    expect(withReason.status).toBe(200);
    expect((await withReason.json()).warnings).toBeUndefined();

    const missing = await restoreWith({});
    expect(missing.status).toBe(200);
    expect(await missing.json()).toMatchObject({ ok: true, warnings: ['reason_missing'] });

    const blank = await restoreWith({ reason: '   ' });
    expect(await blank.json()).toMatchObject({ warnings: ['reason_missing'] });

    expect(reasons()).toEqual(['오판정: 서로 다른 일', null, null]);
  });

  it('restores bare UUID memories that apply accepted', async () => {
    mementoConfig.supersedeApplyEnabled = true;
    const [oldId, newId, uuidCandidateId] = [randomUUID(), randomUUID(), randomUUID()];
    insertSeedMemory(db, { id: oldId, content: 'U 옛 본문', createdAt: isoDaysAgo(20) });
    insertSeedMemory(db, { id: newId, content: 'U 새 본문', createdAt: isoDaysAgo(10) });
    db.prepare(
      `INSERT INTO memory_supersede_candidate (
         id, old_memory_id, new_memory_id, owner_id, project_id, privacy_scope, memory_type, verdict,
         rationale, evidence_quote, old_content_sha256, new_content_sha256, provider, model,
         prompt_version, input_hash, llm_logical_request_id, created_at
       ) VALUES (?, ?, ?, NULL, NULL, 'private', 'semantic', 'confirmed', '근거', NULL, ?, ?,
                 'gemini', 'm', 'v', ?, NULL, '2026-11-01T00:00:00.000Z')`,
    ).run(uuidCandidateId, oldId, newId, sha256('U 옛 본문'), sha256('U 새 본문'), uuidCandidateId);

    expect((await post(`/memory/supersede-candidates/${uuidCandidateId}/apply`, {})).status).toBe(200);
    const restored = await post(`/memory/items/${oldId}/supersede/restore`, { expected_new_memory_id: newId });
    expect(restored.status).toBe(200);
    expect(await restored.json()).toMatchObject({ ok: true, outcome: { kind: 'restored' } });
  });

  it('refuses approval without an authenticated dashboard session', async () => {
    mementoConfig.supersedeApplyEnabled = true;
    const bare = baseUrl.replace(/\/admin$/, '/no-session');

    const apply = await post(`/memory/supersede-candidates/${candidateId}/apply`, {}, bare);
    expect(apply.status).toBe(401);
    expect(await apply.json()).toMatchObject({ code: 'SESSION_REQUIRED' });
    expect(pointer()).toBeNull();
    expect(eventActors()).toEqual([]);
  });

  it('#1983: partial 은 accept_lost_facts 가 불리언 true 일 때만 적용한다', async () => {
    mementoConfig.supersedeApplyEnabled = true;
    db.prepare("UPDATE memory_supersede_candidate SET verdict = 'partial' WHERE id = ?").run(candidateId);
    const apply = (body: unknown) => post(`/memory/supersede-candidates/${candidateId}/apply`, body);

    for (const body of [{}, { accept_lost_facts: 'true' }, { accept_lost_facts: 1 }]) {
      const refused = await apply(body);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ code: 'verdict_not_applicable' });
    }
    expect(pointer()).toBeNull();

    expect((await apply({ accept_lost_facts: true })).status).toBe(200);
    expect(pointer()).toBe('mem_B');
  });

  it('#1992: 다시 판정된 쌍의 낡은 행은 409 judged_again 이다', async () => {
    mementoConfig.supersedeApplyEnabled = true;
    db.prepare(
      `INSERT INTO memory_supersede_candidate (
         id, old_memory_id, new_memory_id, privacy_scope, memory_type, verdict, rationale,
         old_content_sha256, new_content_sha256, provider, model, prompt_version, input_hash, created_at
       ) VALUES ('later', 'mem_A', 'mem_B', 'private', 'semantic', 'confirmed', '근거', 'a', 'b', 'p', 'm', 'v', 'later', '2026-11-02T00:00:00.000Z')`,
    ).run();

    const refused = await post(`/memory/supersede-candidates/${candidateId}/apply`, {});

    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: 'judged_again' });
    expect(pointer()).toBeNull();

    const dismiss = await post(`/memory/supersede-candidates/${candidateId}/dismiss`, { reason: '다름' });
    expect(dismiss.status).toBe(409);
    expect(await dismiss.json()).toMatchObject({ code: 'judged_again' });
  });

  it('validates input before touching the database', async () => {
    mementoConfig.supersedeApplyEnabled = true;

    expect((await post('/memory/supersede-candidates/not-a-uuid/apply', {})).status).toBe(400);
    expect((await post(`/memory/supersede-candidates/${candidateId}/apply`, { reason: 7 })).status).toBe(400);
    expect((await post('/memory/items/mem_A/supersede/restore', {})).status).toBe(400);
    expect((await post('/memory/items/A/supersede/restore', { expected_new_memory_id: 'mem_B' })).status).toBe(400);
    expect((await post(`/memory/supersede-candidates/${randomUUID()}/apply`, {})).status).toBe(404);
    expect(pointer()).toBeNull();
  });

  it('lists candidates for the dashboard session and dismisses without apply flag', async () => {
    const list = await get('/memory/supersede-candidates?page_size=25&page=1');
    expect(list.status).toBe(200);
    const payload = await list.json();
    expect(payload.candidates).toHaveLength(1);
    expect(payload.candidates[0]).toMatchObject({
      id: candidateId,
      old_memory_id: 'mem_A',
      new_memory_id: 'mem_B',
      evidence_quote: null,
      supersede_apply_enabled: false,
    });

    mementoConfig.supersedeApplyEnabled = false;
    const dismissed = await post(`/memory/supersede-candidates/${candidateId}/dismiss`, { reason: '아님' });
    expect(dismissed.status).toBe(200);
    expect(
      db.prepare('SELECT dismissed_at FROM memory_supersede_candidate WHERE id = ?').get(candidateId),
    ).toMatchObject({ dismissed_at: expect.any(String) });

    const after = await get('/memory/supersede-candidates?page_size=25&page=1');
    expect((await after.json()).candidates).toHaveLength(0);
  });

  it('#1640: list includes evidence_quote and normalizes blank to null', async () => {
    const quotedId = randomUUID();
    const blankId = randomUUID();
    insertSeedMemory(db, { id: 'mem_Q1', content: 'Q1', createdAt: isoDaysAgo(20) });
    insertSeedMemory(db, { id: 'mem_Q2', content: 'Q2', createdAt: isoDaysAgo(10) });
    insertSeedMemory(db, { id: 'mem_B1', content: 'B1', createdAt: isoDaysAgo(20) });
    insertSeedMemory(db, { id: 'mem_B2', content: 'B2', createdAt: isoDaysAgo(10) });
    db.prepare(
      `INSERT INTO memory_supersede_candidate (
         id, old_memory_id, new_memory_id, owner_id, project_id, privacy_scope, memory_type, verdict,
         rationale, evidence_quote, old_content_sha256, new_content_sha256, provider, model,
         prompt_version, input_hash, llm_logical_request_id, created_at
       ) VALUES (?, 'mem_Q1', 'mem_Q2', NULL, NULL, 'private', 'semantic', 'confirmed', '근거',
                 '옛 본문 인용', ?, ?, 'gemini', 'm', 'v', ?, NULL, '2026-11-02T00:00:00.000Z')`,
    ).run(quotedId, sha256('Q1'), sha256('Q2'), quotedId);
    db.prepare(
      `INSERT INTO memory_supersede_candidate (
         id, old_memory_id, new_memory_id, owner_id, project_id, privacy_scope, memory_type, verdict,
         rationale, evidence_quote, old_content_sha256, new_content_sha256, provider, model,
         prompt_version, input_hash, llm_logical_request_id, created_at
       ) VALUES (?, 'mem_B1', 'mem_B2', NULL, NULL, 'private', 'semantic', 'pending', '근거',
                 '   ', ?, ?, 'gemini', 'm', 'v', ?, NULL, '2026-11-03T00:00:00.000Z')`,
    ).run(blankId, sha256('B1'), sha256('B2'), blankId);

    const list = await get('/memory/supersede-candidates?page_size=25&page=1');
    expect(list.status).toBe(200);
    const byId = Object.fromEntries(
      ((await list.json()).candidates as Array<{ id: string; evidence_quote: string | null }>).map((row) => [
        row.id,
        row.evidence_quote,
      ]),
    );
    expect(byId[quotedId]).toBe('옛 본문 인용');
    expect(byId[blankId]).toBeNull();
    expect(byId[candidateId]).toBeNull();
  });

  it('parses list query params', () => {
    expect(parseSupersedeCandidateListQuery({ page_size: '25', page: '2' })).toMatchObject({
      page_size: 25,
      page: 2,
    });
    expect(parseSupersedeCandidateListQuery({ verdict: 'nope' })).toMatchObject({ status: 400 });
    expect(parseSupersedeCandidateListQuery({ restore_review: 'true' })).toEqual({ restore_review: true });
    expect(parseSupersedeCandidateListQuery({ restore_review: 'yes' })).toMatchObject({ status: 400 });
  });

  it('lists only auto-applied events, filtered by period, and requires a session (#1940)', async () => {
    const insertEvent = (actor: string, createdAt: string) =>
      db
        .prepare(
          `INSERT INTO memory_supersede_event (id, action, old_memory_id, new_memory_id, candidate_id, actor, reason,
             old_content_sha256, new_content_sha256, created_at)
           VALUES (?, 'applied', 'mem_A', 'mem_B', ?, ?, '자동 적용', 'x', 'y', ?)`,
        )
        .run(randomUUID(), candidateId, actor, createdAt);
    insertEvent('auto:supersede-judge', '2026-12-02T01:00:00.000Z');
    insertEvent('auto:supersede-judge', '2026-12-09T01:00:00.000Z');
    insertEvent('session:abc', '2026-12-02T02:00:00.000Z');

    const week = await get('/memory/supersede-auto-applied?from=2026-12-01&to=2026-12-08');
    expect(week.status).toBe(200);
    const body = (await week.json()) as { items: Array<{ applied_at: string; old_content_preview: string }>; total_count: number };
    expect(body.total_count).toBe(1);
    expect(body.items.map((item) => item.applied_at)).toEqual(['2026-12-02T01:00:00.000Z']);
    expect(body.items[0]?.old_content_preview).toBe('A 본문');

    expect(((await (await get('/memory/supersede-auto-applied')).json()) as { total_count: number }).total_count).toBe(2);
    expect((await get('/memory/supersede-auto-applied?from=not-a-date')).status).toBe(400);
    const bare = baseUrl.replace(/\/admin$/, '/no-session');
    expect((await get('/memory/supersede-auto-applied', bare)).status).toBe(401);
  });

  it('parses auto-applied query params', () => {
    expect(parseAutoAppliedQuery({ from: '2026-12-01', to: '2026-12-08T00:00:00Z', limit: '50' })).toEqual({
      from: '2026-12-01T00:00:00.000Z',
      to: '2026-12-08T00:00:00.000Z',
      limit: 50,
    });
    expect(parseAutoAppliedQuery({})).toEqual({});
    for (const bad of [{ from: 'x' }, { from: '2026-12-01T00:00:00' }, { to: '2026-13-45' }, { limit: '0' }, { limit: '501' }, { limit: '1.5' }, { from: ['a', 'b'] }]) {
      expect(parseAutoAppliedQuery(bad)).toHaveProperty('error');
    }
  });

  it('#1943: keep needs a session and a reason, and refuses a pair that is not under restore review', async () => {
    const empty = await post(`/memory/supersede-candidates/${candidateId}/keep`, { reason: '  ' });
    expect(empty.status).toBe(400);
    const notReview = await post(`/memory/supersede-candidates/${candidateId}/keep`, { reason: '유지' });
    expect(notReview.status).toBe(409);
    expect(await notReview.json()).toMatchObject({ code: 'not_restore_review' });
    const bare = baseUrl.replace(/\/admin$/, '/no-session');
    expect((await post(`/memory/supersede-candidates/${candidateId}/keep`, { reason: '유지' }, bare)).status).toBe(401);
  });

  it('rejects dismiss when reason is empty', async () => {
    const res = await post(`/memory/supersede-candidates/${candidateId}/dismiss`, { reason: '   ' });
    expect(res.status).toBe(400);
  });
});
