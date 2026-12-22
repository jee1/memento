/**
 * 그림 설명 작업 표, 점유, 되돌림, 삭제 트리거 (#1937 spec 21.3, 21.5, 16절 단계 9).
 */
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestMemory, setupTestDatabase } from '../../../../test/helpers/test-database.js';
import { hardDeleteMemoryItem, softDeleteMemoryItem } from '../../../forgetting/index.js';
import {
  assertDescriptionQueueRoom,
  claimNextDescriptionJob,
  deleteDescriptionJob,
  descriptionLease,
  descriptionRetryDelayMs,
  DESCRIPTION_MAX_AGE_MS,
  DESCRIPTION_QUEUE_LIMIT,
  insertDescriptionJob,
  retryDescriptionJob,
  type DescriptionJobRow,
  type DescriptionJobState,
} from '../attachment-description-job.js';

const OWNER = JSON.stringify({ bootId: 'b', pidNs: 'n', pid: 4242, startTime: '1' });
const OTHER_OWNER = JSON.stringify({ bootId: 'b', pidNs: 'n', pid: 999, startTime: '2' });
const T0 = Date.UTC(2026, 11, 11, 0, 0, 0);
const MINUTE = 60_000;
let db: Database.Database;
let seq = 0;

beforeEach(async () => {
  db = await setupTestDatabase();
  seq = 0;
});
afterEach(() => db.close());

function memory(): string {
  return createTestMemory(db, { content: `그림 기억 ${seq++}\n설명`, type: 'episodic' });
}

/** 시각은 T0 에서 센 ms. dueAt 을 안 주면 넣은 그대로(만든 때) 둔다 */
function job(memoryId: string, over: { createdAt?: number; dueAt?: number; state?: DescriptionJobState } = {}): string {
  const id = `job-${seq++}`;
  insertDescriptionJob(db, { id, memoryId, createdAt: new Date(T0 + (over.createdAt ?? 0)).toISOString() });
  if (over.dueAt !== undefined) db.prepare('UPDATE attachment_description_job SET next_attempt_at = ? WHERE id = ?').run(T0 + over.dueAt, id);
  if (over.state === 'running') {
    db.prepare(`UPDATE attachment_description_job SET state = 'running', lease_owner = ?, child = ? WHERE id = ?`).run(OWNER, OWNER, id);
  }
  return id;
}

/** 지금 점유하고, 잡힌 행이 id 인지 본다 */
function claim(id: string, now: number): DescriptionJobRow {
  const claimed = claimNextDescriptionJob(db, OWNER, now);
  expect(claimed?.id).toBe(id);
  return claimed!;
}

const row = (id: string): DescriptionJobRow => descriptionLease.read(db, id)!;

describe('대기열과 점유', () => {
  it('넣은 때부터 점유되고, next_attempt_at 이 1ms 뒤인 행은 그때까지 잡히지 않는다', () => {
    const ready = job(memory());
    expect(claim(ready, T0)).toMatchObject({ state: 'running', interrupts: 1, lease_owner: OWNER, lease_until: T0 + 120_000 });
    deleteDescriptionJob(db, ready);
    const soon = job(memory(), { dueAt: 1 });
    expect(claimNextDescriptionJob(db, OWNER, T0)).toBeNull();
    claim(soon, T0 + 1);
  });

  it('unavailable 이 적은 것 먼저, 같으면 created_at 이 이른 것부터 잡는다', () => {
    const id = memory();
    const late = job(id, { createdAt: 9000 });
    const early = job(id, { createdAt: 1000 });
    const fresh = job(id, { createdAt: 5000 });
    db.prepare('UPDATE attachment_description_job SET unavailable = 1 WHERE id IN (?, ?)').run(early, late);
    for (const expected of [fresh, early, late]) {
      claim(expected, T0 + 10_000);
      deleteDescriptionJob(db, expected);
    }
  });

  it('running 이나 자식이 남은 cancelled 가 있으면 잡지 않고, 자식 없는 cancelled 는 막지 않는다', () => {
    const id = memory();
    const first = job(id);
    const running = job(id, { state: 'running' });
    expect(claimNextDescriptionJob(db, OWNER, T0)).toBeNull();
    db.prepare(`UPDATE attachment_description_job SET state = 'cancelled' WHERE id = ?`).run(running);
    expect(claimNextDescriptionJob(db, OWNER, T0)).toBeNull();
    db.prepare('UPDATE attachment_description_job SET child = NULL WHERE id = ?').run(running);
    claim(first, T0);
  });

  it(`queued 와 running 합이 ${DESCRIPTION_QUEUE_LIMIT} 이면 attachment_busy, cancelled 는 세지 않는다`, () => {
    const id = memory();
    db.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO attachment_description_job (id, memory_id, state, next_attempt_at, created_at)
       SELECT 'fill-' || i, ?, 'queued', ?, ? FROM n`,
    ).run(DESCRIPTION_QUEUE_LIMIT - 2, id, T0, new Date(T0).toISOString());
    job(id, { state: 'running' });
    db.prepare(`INSERT INTO attachment_description_job (id, memory_id, state, next_attempt_at, created_at)
      VALUES ('gone', ?, 'cancelled', ?, ?)`).run(id, T0, new Date(T0).toISOString());
    expect(() => assertDescriptionQueueRoom(db)).not.toThrow();
    job(id);
    expect(() => job(id)).toThrow(expect.objectContaining({ code: 'attachment_busy' }));
  });

  it.each([
    ['소프트 삭제', (target: string) => softDeleteMemoryItem(db, target, { reason: 'test', policy: 'test' })],
    ['영구 삭제', (target: string) => hardDeleteMemoryItem(db, target, { reason: 'test', policy: 'test' }, { force: true })],
  ])('%s: 그 기억의 행만 cancelled 로 둔다', (_label, del) => {
    const target = memory();
    const own = job(target);
    const running = job(target, { state: 'running' });
    const other = job(memory());
    del(target);
    expect([own, running, other].map((id) => row(id).state)).toEqual(['cancelled', 'cancelled', 'queued']);
  });

  it('행 하나를 지운다', () => {
    const id = memory();
    const gone = job(id);
    const keep = job(id);
    deleteDescriptionJob(db, gone);
    expect(descriptionLease.read(db, gone)).toBeNull();
    expect(descriptionLease.read(db, keep)).not.toBeNull();
  });
});

describe('되돌림', () => {
  it('간격은 1, 2, 4, 8, 16분이고 6부터 30분', () => {
    expect([1, 2, 3, 4, 5, 6, 7].map(descriptionRetryDelayMs)).toEqual([1, 2, 4, 8, 16, 30, 30].map((m) => m * MINUTE));
  });

  it('unavailable: 행을 되돌리고, 1분 안에 돌 대기 행은 1분 뒤로 미루고, 더 늦은 행은 그대로 둔다', () => {
    const id = memory();
    const now = T0 + 10_000;
    const target = job(id);
    const due = job(id, { createdAt: 1000 });
    const within = job(id, { dueAt: 10_000 + MINUTE - 1 });
    const later = job(id, { dueAt: 10_000 + MINUTE + 1 });
    db.prepare('UPDATE attachment_description_job SET unavailable = 2, rejects = 1, child = ? WHERE id = ?').run(OWNER, target);
    db.prepare('UPDATE attachment_description_job SET unavailable = 3 WHERE id = ?').run(due);
    const claimed = claim(target, now);
    expect(retryDescriptionJob(db, claimed, 'attachment_description_unavailable', now)).toBe(true);
    expect(row(target)).toEqual({
      id: target,
      memory_id: id,
      state: 'queued',
      next_attempt_at: now + 4 * MINUTE,
      interrupts: 0,
      unavailable: 3,
      rejects: 1,
      lease_owner: null,
      lease_until: null,
      child: null,
      created_at: new Date(T0).toISOString(),
      started_at: new Date(now).toISOString(),
    });
    expect([due, within, later].map((other) => row(other).next_attempt_at)).toEqual([now + MINUTE, now + MINUTE, now + MINUTE + 1]);
  });

  it('unavailable 을 네 번 거듭해도 앞서 멈춘 횟수(interrupts)는 늘지도 줄지도 않는다', () => {
    const id = job(memory());
    db.prepare('UPDATE attachment_description_job SET interrupts = 2 WHERE id = ?').run(id);
    let now = T0;
    for (let i = 1; i <= 4; i++) {
      const claimed = claim(id, now);
      expect(claimed.interrupts).toBe(3);
      expect(retryDescriptionJob(db, claimed, 'attachment_description_unavailable', now)).toBe(true);
      expect(row(id)).toMatchObject({ interrupts: 2, unavailable: i });
      now = row(id).next_attempt_at;
    }
  });

  it.each([
    ['14일 - 1ms 는 되돌린다', DESCRIPTION_MAX_AGE_MS - 1, true, 'queued'],
    ['14일은 끝이고 행을 고치지 않는다', DESCRIPTION_MAX_AGE_MS, false, 'running'],
  ])('unavailable 나이: %s', (_label, age, retried, state) => {
    const id = job(memory());
    const claimed = claim(id, T0 + age);
    expect(retryDescriptionJob(db, claimed, 'attachment_description_unavailable', T0 + age)).toBe(retried);
    expect(row(id).state).toBe(state);
    if (!retried) expect(row(id)).toEqual(claimed);
  });

  it('unclean 과 timeout 은 바로 다시 돌고 합쳐 셋째에 끝난다. 다른 대기 행은 미루지 않는다', () => {
    const id = memory();
    const target = job(id);
    const other = job(id, { createdAt: 1 });
    const now = T0 + 10_000;
    for (const [i, error] of (['attachment_description_unclean', 'attachment_conversion_timeout'] as const).entries()) {
      expect(retryDescriptionJob(db, claim(target, now), error, now)).toBe(true);
      expect(row(target)).toMatchObject({ state: 'queued', next_attempt_at: now, rejects: i + 1, unavailable: 0, interrupts: 0, lease_owner: null });
    }
    const third = claim(target, now);
    expect(retryDescriptionJob(db, third, 'attachment_description_unclean', now)).toBe(false);
    expect(row(target)).toEqual(third);
    expect(row(other).next_attempt_at).toBe(T0 + 1);
  });

  it.each(['attachment_conversion_failed', 'attachment_description_interrupted'] as const)('%s 는 다시 돌리지 않는다', (error) => {
    const claimed = claim(job(memory()), T0);
    expect(retryDescriptionJob(db, claimed, error, T0)).toBe(false);
    expect(row(claimed.id)).toEqual(claimed);
  });

  it('그 사이 주인이 바뀌었거나 취소된 행은 고치지 않고, 다른 대기 행도 미루지 않는다', () => {
    const id = memory();
    const claimed = claim(job(id), T0);
    const other = job(id);
    const stale = { ...claimed, lease_owner: OTHER_OWNER };
    expect(retryDescriptionJob(db, stale, 'attachment_description_unavailable', T0)).toBe(false);
    expect(row(claimed.id)).toEqual(claimed);
    db.prepare(`UPDATE attachment_description_job SET state = 'cancelled' WHERE id = ?`).run(claimed.id);
    expect(retryDescriptionJob(db, claimed, 'attachment_description_unavailable', T0)).toBe(false);
    expect(row(claimed.id).state).toBe('cancelled');
    expect(row(other).next_attempt_at).toBe(T0);
  });
});
