import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import { mementoConfig } from '../../../shared/config/index.js';
import { querySupersedeCandidates } from './supersede-candidate-list-service.js';
import {
  dismissSupersedeCandidate,
  applySupersedeCandidate,
  keepSupersededMemory,
  restoreSupersededMemory,
} from './supersede-apply-service.js';
import {
  closeSupersedeTestDb,
  createSupersedeTestDb,
  insertSeedMemory,
  isoDaysAgo,
} from './__tests__/supersede-test-support.js';

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

describe('querySupersedeCandidates (#1618)', () => {
  let db: Database.Database;

  beforeEach(async () => {
    db = await createSupersedeTestDb();
  });

  afterEach(() => {
    closeSupersedeTestDb(db);
  });

  function insertCandidate(
    oldId: string,
    newId: string,
    opts: { projectId?: string | null; verdict?: string; createdAt?: string } = {},
  ): string {
    const id = randomUUID();
    const old = db.prepare('SELECT content FROM memory_item WHERE id = ?').get(oldId) as { content: string };
    const next = db.prepare('SELECT content FROM memory_item WHERE id = ?').get(newId) as { content: string };
    db.prepare(
      `INSERT INTO memory_supersede_candidate (
         id, old_memory_id, new_memory_id, owner_id, project_id, privacy_scope, memory_type, verdict,
         rationale, evidence_quote, old_content_sha256, new_content_sha256, provider, model,
         prompt_version, input_hash, llm_logical_request_id, created_at
       ) VALUES (?, ?, ?, NULL, ?, 'private', 'semantic', ?, '근거', NULL, ?, ?, 'gemini', 'm', 'v', ?, NULL, ?)`,
    ).run(
      id,
      oldId,
      newId,
      opts.projectId ?? null,
      opts.verdict ?? 'confirmed',
      sha256(old.content),
      sha256(next.content),
      id,
      opts.createdAt ?? '2026-11-01T00:00:00.000Z',
    );
    return id;
  }

  it('#1943: 포인터가 살아 있는 쌍은 최신 판정이 compatible 이어도 기본 목록에 나오고 복원 검토로 표시되며 되돌릴 수 있다', () => {
    insertSeedMemory(db, { id: 'mem_A', content: 'A', createdAt: isoDaysAgo(10) });
    insertSeedMemory(db, { id: 'mem_B', content: 'B', createdAt: isoDaysAgo(5) });
    const applied = insertCandidate('mem_A', 'mem_B');
    expect(applySupersedeCandidate(db, { candidateId: applied, actor: 'session:abc' })).toMatchObject({ kind: 'applied' });
    const rejudged = insertCandidate('mem_A', 'mem_B', { verdict: 'compatible', createdAt: '2026-12-05T00:00:00.000Z' });

    const listed = querySupersedeCandidates(db, {}).candidates;
    expect(listed.map((row) => [row.id, row.verdict, row.lifecycle_status, row.restore_review])).toEqual([
      [rejudged, 'compatible', 'applied', true],
    ]);
    expect(querySupersedeCandidates(db, { restore_review: true }).candidates.map((row) => row.id)).toEqual([rejudged]);

    expect(restoreSupersededMemory(db, { oldMemoryId: 'mem_A', expectedNewMemoryId: 'mem_B', actor: 'session:abc' })).toMatchObject({
      kind: 'restored',
    });
    expect(querySupersedeCandidates(db, {}).candidates).toEqual([]);
    expect(querySupersedeCandidates(db, { verdict: 'compatible' }).candidates.map((row) => row.lifecycle_status)).toEqual(['restored']);
    expect(querySupersedeCandidates(db, { restore_review: true }).candidates).toEqual([]);
  });

  it('#1943: 복원 검토 쌍을 숨김 유지로 처리하면 사유가 사건에 남고 복원 검토에서 빠지며 포인터는 그대로다', () => {
    insertSeedMemory(db, { id: 'mem_A', content: 'A', createdAt: isoDaysAgo(10) });
    insertSeedMemory(db, { id: 'mem_B', content: 'B', createdAt: isoDaysAgo(5) });
    const applied = insertCandidate('mem_A', 'mem_B');
    applySupersedeCandidate(db, { candidateId: applied, actor: 'session:abc' });
    const rejudged = insertCandidate('mem_A', 'mem_B', { verdict: 'partial', createdAt: '2026-12-05T00:00:00.000Z' });

    expect(keepSupersededMemory(db, { candidateId: applied, actor: 'session:abc', reason: 'x' })).toEqual({
      kind: 'rejected',
      reason: 'not_restore_review',
    });
    expect(keepSupersededMemory(db, { candidateId: rejudged, actor: 'session:abc', reason: '판정자 둘이 통째 대체로 봄' })).toMatchObject({
      kind: 'kept',
    });
    expect(keepSupersededMemory(db, { candidateId: rejudged, actor: 'session:abc', reason: 'again' })).toEqual({
      kind: 'rejected',
      reason: 'already_kept',
    });

    expect(querySupersedeCandidates(db, {}).candidates.map((row) => [row.id, row.lifecycle_status, row.restore_review])).toEqual([
      [rejudged, 'applied', false],
    ]);
    expect(querySupersedeCandidates(db, { restore_review: true }).candidates).toEqual([]);
    expect(db.prepare("SELECT superseded_by FROM memory_item WHERE id = 'mem_A'").get()).toEqual({ superseded_by: 'mem_B' });
    expect(
      db.prepare("SELECT action, candidate_id, actor, reason FROM memory_supersede_event WHERE action = 'kept'").all(),
    ).toEqual([{ action: 'kept', candidate_id: rejudged, actor: 'session:abc', reason: '판정자 둘이 통째 대체로 봄' }]);
  });

  it('#1943: 숨김 유지는 쌍에 묶여 다시 판정해도 복원 검토로 돌아오지 않는다', () => {
    insertSeedMemory(db, { id: 'mem_A', content: 'A', createdAt: isoDaysAgo(10) });
    insertSeedMemory(db, { id: 'mem_B', content: 'B', createdAt: isoDaysAgo(5) });
    applySupersedeCandidate(db, { candidateId: insertCandidate('mem_A', 'mem_B'), actor: 'session:abc' });
    const first = insertCandidate('mem_A', 'mem_B', { verdict: 'partial', createdAt: '2026-12-05T00:00:00.000Z' });
    keepSupersededMemory(db, { candidateId: first, actor: 'session:abc', reason: '유지' });
    const second = insertCandidate('mem_A', 'mem_B', { verdict: 'compatible', createdAt: '2026-12-06T00:00:00.000Z' });

    expect(querySupersedeCandidates(db, {}).candidates.map((row) => [row.id, row.restore_review])).toEqual([[second, false]]);
    expect(keepSupersededMemory(db, { candidateId: second, actor: 'session:abc', reason: '또' })).toEqual({
      kind: 'rejected',
      reason: 'already_kept',
    });
  });

  it.each([
    ['옛 기억', 'mem_A'],
    ['새 기억', 'mem_B'],
  ])('#1943: 숨김 유지 뒤 %s 본문이 바뀌면 다시 복원 검토로 뜨고 다시 처리할 수 있다', (_name, changed) => {
    insertSeedMemory(db, { id: 'mem_A', content: 'A', createdAt: isoDaysAgo(10) });
    insertSeedMemory(db, { id: 'mem_B', content: 'B', createdAt: isoDaysAgo(5) });
    applySupersedeCandidate(db, { candidateId: insertCandidate('mem_A', 'mem_B'), actor: 'session:abc' });
    const review = insertCandidate('mem_A', 'mem_B', { verdict: 'partial', createdAt: '2026-12-05T00:00:00.000Z' });
    keepSupersededMemory(db, { candidateId: review, actor: 'session:abc', reason: '유지' });
    expect(querySupersedeCandidates(db, { restore_review: true }).candidates).toEqual([]);

    db.prepare('UPDATE memory_item SET content = ? WHERE id = ?').run(`${changed} 고쳐 씀`, changed);

    const listed = querySupersedeCandidates(db, { restore_review: true });
    expect(listed.candidates.map((row) => row.id)).toEqual([review]);
    expect(listed.pagination).toMatchObject({ total_count: 1, total_pages: 1 });
    expect(querySupersedeCandidates(db, {}).candidates.map((row) => row.restore_review)).toEqual([true]);
    expect(keepSupersededMemory(db, { candidateId: review, actor: 'session:abc', reason: '고친 뒤에도 유지' })).toMatchObject({
      kind: 'kept',
    });
    expect(querySupersedeCandidates(db, { restore_review: true }).candidates).toEqual([]);
  });

  it('#1943: 최신 판정이 아니거나 새 기억이 지워져 옛 기억이 이미 보이면 숨김 유지를 받지 않는다', () => {
    insertSeedMemory(db, { id: 'mem_A', content: 'A', createdAt: isoDaysAgo(10) });
    insertSeedMemory(db, { id: 'mem_B', content: 'B', createdAt: isoDaysAgo(5) });
    applySupersedeCandidate(db, { candidateId: insertCandidate('mem_A', 'mem_B'), actor: 'session:abc' });
    const older = insertCandidate('mem_A', 'mem_B', { verdict: 'compatible', createdAt: '2026-12-05T00:00:00.000Z' });
    const latest = insertCandidate('mem_A', 'mem_B', { verdict: 'partial', createdAt: '2026-12-06T00:00:00.000Z' });

    expect(keepSupersededMemory(db, { candidateId: older, actor: 'session:abc', reason: 'x' })).toEqual({
      kind: 'rejected',
      reason: 'not_restore_review',
    });
    db.prepare("UPDATE memory_item SET is_deleted = 1 WHERE id = 'mem_B'").run();
    expect(querySupersedeCandidates(db, { restore_review: true }).candidates).toEqual([]);
    expect(keepSupersededMemory(db, { candidateId: latest, actor: 'session:abc', reason: 'x' })).toEqual({
      kind: 'rejected',
      reason: 'not_restore_review',
    });
  });

  it('#1943: 같은 시각의 두 판정은 id 가 큰 쪽만 최신으로 본다', () => {
    insertSeedMemory(db, { id: 'mem_A', content: 'A', createdAt: isoDaysAgo(10) });
    insertSeedMemory(db, { id: 'mem_B', content: 'B', createdAt: isoDaysAgo(5) });
    const ids = [insertCandidate('mem_A', 'mem_B'), insertCandidate('mem_A', 'mem_B', { verdict: 'pending' })].sort();
    expect(querySupersedeCandidates(db, {}).candidates.map((row) => row.id)).toEqual([ids[1]]);
  });

  it('defaults to confirmed and pending without dismissed rows', () => {
    insertSeedMemory(db, { id: 'mem_A', content: 'A', createdAt: isoDaysAgo(10), projectId: 'p1' });
    insertSeedMemory(db, { id: 'mem_B', content: 'B', createdAt: isoDaysAgo(5), projectId: 'p1' });
    insertSeedMemory(db, { id: 'mem_C', content: 'C', createdAt: isoDaysAgo(5), projectId: 'p2' });
    insertSeedMemory(db, { id: 'mem_D', content: 'D', createdAt: isoDaysAgo(5), projectId: 'p2' });
    const keep = insertCandidate('mem_A', 'mem_B', { projectId: 'p1' });
    insertCandidate('mem_C', 'mem_D', { projectId: 'p2', verdict: 'compatible' });
    const dismissedId = insertCandidate('mem_A', 'mem_C', { projectId: 'p1', verdict: 'pending' });
    dismissSupersedeCandidate(db, { candidateId: dismissedId, actor: 'op' });

    const scoped = querySupersedeCandidates(db, { project_id: 'p1' });
    expect(scoped.candidates.map((row) => row.id)).toEqual([keep]);
    expect(scoped.filters_applied.project_id).toBe('p1');
  });

  it('reflects applied lifecycle after approval', () => {
    mementoConfig.supersedeApplyEnabled = true;
    insertSeedMemory(db, { id: 'mem_A', content: 'A', createdAt: isoDaysAgo(10) });
    insertSeedMemory(db, { id: 'mem_B', content: 'B', createdAt: isoDaysAgo(5) });
    const id = insertCandidate('mem_A', 'mem_B');
    applySupersedeCandidate(db, { candidateId: id, actor: 'op' });
    const row = querySupersedeCandidates(db, { lifecycle_status: 'applied' }).candidates[0];
    expect(row.lifecycle_status).toBe('applied');
    mementoConfig.supersedeApplyEnabled = false;
  });

  it('#1638: shows target_deleted when new is soft-deleted (matches read path)', () => {
    mementoConfig.supersedeApplyEnabled = true;
    insertSeedMemory(db, { id: 'mem_A', content: 'A', createdAt: isoDaysAgo(10) });
    insertSeedMemory(db, { id: 'mem_B', content: 'B', createdAt: isoDaysAgo(5) });
    const id = insertCandidate('mem_A', 'mem_B');
    applySupersedeCandidate(db, { candidateId: id, actor: 'op' });
    db.prepare('UPDATE memory_item SET is_deleted = 1, deleted_at = ? WHERE id = ?').run(isoDaysAgo(0), 'mem_B');

    const row = querySupersedeCandidates(db, { lifecycle_status: 'target_deleted' }).candidates[0];
    expect(row.lifecycle_status).toBe('target_deleted');
    expect(row.old_superseded_by).toBe('mem_B');
    mementoConfig.supersedeApplyEnabled = false;
  });

  it('#1637: dangling pointer on old lists dangling_pointer and exposes old_superseded_by for restore', () => {
    mementoConfig.supersedeApplyEnabled = true;
    insertSeedMemory(db, { id: 'mem_old', content: 'old', createdAt: isoDaysAgo(10) });
    insertSeedMemory(db, { id: 'mem_new1', content: 'n1', createdAt: isoDaysAgo(5) });
    insertSeedMemory(db, { id: 'mem_new2', content: 'n2', createdAt: isoDaysAgo(4) });
    insertCandidate('mem_old', 'mem_new2', { verdict: 'confirmed' });
    const appliedId = insertCandidate('mem_old', 'mem_new1', { verdict: 'confirmed' });
    applySupersedeCandidate(db, { candidateId: appliedId, actor: 'op' });
    db.prepare('DELETE FROM memory_item WHERE id = ?').run('mem_new1');

    const dangling = querySupersedeCandidates(db, { lifecycle_status: 'dangling_pointer' }).candidates[0];
    expect(dangling.old_memory_id).toBe('mem_old');
    expect(dangling.new_memory_id).toBe('mem_new2');
    expect(dangling.old_superseded_by).toBe('mem_new1');

    const restored = restoreSupersededMemory(db, {
      oldMemoryId: 'mem_old',
      expectedNewMemoryId: 'mem_new1',
      actor: 'op',
    });
    expect(restored.kind).toBe('restored');
    applySupersedeCandidate(db, { candidateId: dangling.id, actor: 'op' });
    const applied = querySupersedeCandidates(db, { lifecycle_status: 'applied' }).candidates.find((r) => r.id === dangling.id);
    expect(applied?.lifecycle_status).toBe('applied');

    mementoConfig.supersedeApplyEnabled = false;
  });
});
