/**
 * 받아쓰기 작업 표, 삭제 트리거, 같은 소리 찾기, 상태 계산 (#1937 spec 19.1 규칙 2, 19.2, 19.3, 16절 단계 4).
 */
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestMemory, setupTestDatabase } from '../../../../test/helpers/test-database.js';
import { hardDeleteMemoryItem, softDeleteMemoryItem } from '../../../forgetting/index.js';
import {
  assertQueueRoom,
  claimNextJob,
  findSameAudio,
  insertTranscriptionJob,
  parseProcessMark,
  TRANSCRIPTION_QUEUE_LIMIT,
  transcriptionJobStatesFor,
  transcriptionStatusOf,
  type TranscriptionJobState,
} from '../attachment-transcription-job.js';

const SHA = 'a'.repeat(64);
const OTHER_SHA = 'b'.repeat(64);
const OWNER = JSON.stringify({ bootId: 'b', pidNs: 'n', pid: 4242, startTime: '1' });
let db: Database.Database;
let seq = 0;

beforeEach(async () => {
  db = await setupTestDatabase();
  seq = 0;
});
afterEach(() => db.close());

function audioOrigin(sha256: string, transcription: 'queued' | 'done' | 'failed'): string {
  return JSON.stringify({
    source: 'remember',
    attachments: [
      { kind: 'image', sha256: 'c'.repeat(64), size_bytes: 1, path: 'a.png', converter: 'ocr:x', caller_description: false },
      { kind: 'audio', sha256, size_bytes: 10, path: 'a.m4a', duration_ms: 1000, converter: 'stt:python#0123456789ab', caller_description: false, transcription },
    ],
  });
}

function memory(over: { owner?: string | null; project?: string | null; origin?: string | null; content?: string } = {}): string {
  const id = createTestMemory(db, { content: over.content ?? `소리 기억 ${seq++}\n받아쓰기(stt:python#0123456789ab):\n글`, type: 'episodic' });
  db.prepare('UPDATE memory_item SET owner_id = ?, project_id = ?, origin_source = ? WHERE id = ?')
    .run(over.owner === undefined ? 'owner-1' : over.owner, over.project === undefined ? 'proj-1' : over.project, over.origin === undefined ? audioOrigin(SHA, 'done') : over.origin, id);
  return id;
}

function job(memoryId: string, state: TranscriptionJobState = 'queued', sha256 = SHA): string {
  const id = `job-${seq++}`;
  insertTranscriptionJob(db, { id, memoryId, sha256, spoolExt: 'm4a', sizeBytes: 10, durationMs: 1000, textBudget: 15000, createdAt: new Date(Date.UTC(2026, 11, 11, 0, 0, seq)).toISOString() });
  if (state !== 'queued') db.prepare('UPDATE attachment_transcription_job SET state = ?, lease_owner = ?, child = ? WHERE id = ?').run(state, state === 'running' ? OWNER : null, state === 'running' ? OWNER : null, id);
  return id;
}

const rows = () => db.prepare('SELECT id, memory_id, sha256, state, size_bytes, duration_ms, child FROM attachment_transcription_job ORDER BY id').all();
const key = (over: Partial<{ sha256: string; ownerId: string | null; projectId: string | null }> = {}) => ({ sha256: SHA, ownerId: 'owner-1', projectId: 'proj-1', ...over });

describe('삭제 트리거', () => {
  for (const [label, del] of [
    ['소프트 삭제', (id: string) => softDeleteMemoryItem(db, id, { reason: 'test', policy: 'test' })],
    ['영구 삭제', (id: string) => hardDeleteMemoryItem(db, id, { reason: 'test', policy: 'test' }, { force: true })],
  ] as const) {
    it(`${label}는 그 기억의 할 일 행과 done 표지를 모두 빈 값의 cancelled 로 둔다`, () => {
      const target = memory();
      const keep = memory();
      const queued = job(target, 'queued');
      const running = job(target, 'running');
      const done = job(target, 'done');
      const other = job(keep, 'queued');

      del(target);

      expect(rows()).toEqual([
        { id: queued, memory_id: '', sha256: '', state: 'cancelled', size_bytes: 0, duration_ms: 0, child: null },
        { id: running, memory_id: '', sha256: '', state: 'cancelled', size_bytes: 0, duration_ms: 0, child: OWNER },
        { id: done, memory_id: '', sha256: '', state: 'cancelled', size_bytes: 0, duration_ms: 0, child: null },
        { id: other, memory_id: keep, sha256: SHA, state: 'queued', size_bytes: 10, duration_ms: 1000, child: null },
      ]);
      expect(db.prepare('SELECT COUNT(*) AS n FROM attachment_transcription_job WHERE memory_id = ?').get(target)).toEqual({ n: 0 });
    });
  }

  it('소프트 삭제 뒤 영구 삭제로 두 트리거가 차례로 돌아도 오류 없이 빈 값의 cancelled 하나로 남는다', () => {
    const target = memory();
    const queued = job(target, 'queued');
    softDeleteMemoryItem(db, target, { reason: 'test', policy: 'test' });
    expect(hardDeleteMemoryItem(db, target, { reason: 'test', policy: 'test' }, { force: true })).toBeTruthy();
    expect(rows()).toEqual([{ id: queued, memory_id: '', sha256: '', state: 'cancelled', size_bytes: 0, duration_ms: 0, child: null }]);
  });

  it('작업 표에 쓰지 못하면 기억 삭제도 함께 되돌아가 기억이 남는다', () => {
    const target = memory();
    job(target, 'queued');
    db.exec(`CREATE TRIGGER block_job_update BEFORE UPDATE ON attachment_transcription_job BEGIN SELECT RAISE(ABORT, 'job table blocked'); END;`);
    expect(() => db.transaction(() => softDeleteMemoryItem(db, target, { reason: 'test', policy: 'test' }))()).toThrow('job table blocked');
    expect(db.prepare('SELECT is_deleted FROM memory_item WHERE id = ?').get(target)).toEqual({ is_deleted: 0 });
    expect(() => db.transaction(() => hardDeleteMemoryItem(db, target, { reason: 'test', policy: 'test' }, { force: true }))()).toThrow('job table blocked');
    expect(db.prepare('SELECT COUNT(*) AS n FROM memory_item WHERE id = ?').get(target)).toEqual({ n: 1 });
  });
});

describe('같은 소리 찾기', () => {
  it('대기, 진행, 끝 표지 각각 그 기억을 돌려준다', () => {
    for (const state of ['queued', 'running', 'done'] as const) {
      const transcription = state === 'done' ? 'done' : 'queued';
      const id = memory({ origin: audioOrigin(SHA, transcription) });
      job(id, state);
      expect(findSameAudio(db, key())).toEqual({ memoryId: id, state, type: 'episodic', privacyScope: 'private' });
      db.prepare('DELETE FROM attachment_transcription_job').run();
    }
  });

  it('owner 와 프로젝트가 NULL 인 기억끼리는 걸리고, 다른 owner 와 다른 프로젝트는 걸리지 않는다', () => {
    const nulls = memory({ owner: null, project: null });
    job(nulls, 'done');
    expect(findSameAudio(db, key({ ownerId: null, projectId: null }))?.memoryId).toBe(nulls);
    expect(findSameAudio(db, key())).toBeNull();
    expect(findSameAudio(db, key({ ownerId: 'owner-2', projectId: null }))).toBeNull();
    expect(findSameAudio(db, key({ ownerId: null, projectId: 'proj-1' }))).toBeNull();
    expect(rows()).toHaveLength(1);
  });

  it('지운 기억과 대체된 기억의 소리는 걸리지 않는다', () => {
    const superseded = memory();
    const replacement = memory({ origin: null });
    job(superseded, 'done');
    db.prepare('UPDATE memory_item SET superseded_by = ? WHERE id = ?').run(replacement, superseded);
    expect(findSameAudio(db, key())).toBeNull();

    const deleted = memory();
    job(deleted, 'queued');
    db.prepare('UPDATE memory_item SET is_deleted = 1 WHERE id = ?').run(deleted);
    expect(findSameAudio(db, key())).toBeNull();
  });

  it('origin_source 가 덮였거나 받아쓴 글 머리가 빠진 기억의 표지는 지우고 걸리지 않는다', () => {
    const overwritten = memory({ origin: JSON.stringify({ source: 'remember' }) });
    const marker1 = job(overwritten, 'done');
    const noText = memory({ content: '받아쓴 글을 지운 본문' });
    const marker2 = job(noText, 'done');
    expect(findSameAudio(db, key())).toBeNull();
    expect(rows().map((r) => (r as { id: string }).id)).not.toEqual(expect.arrayContaining([marker1]));
    expect(rows().map((r) => (r as { id: string }).id)).not.toEqual(expect.arrayContaining([marker2]));
  });

  it('origin_source 가 깨진 JSON 인 후보는 오류 없이 건너뛰고 다음 후보를 본다', () => {
    const broken = memory({ origin: '{not json' });
    job(broken, 'done');
    const good = memory();
    job(good, 'done');
    expect(findSameAudio(db, key())?.memoryId).toBe(good);
  });

  it('상태가 맞지 않는 항목(실패로 끝난 소리)은 걸리지 않고, 대기 행은 지우지 않는다', () => {
    const failed = memory({ origin: audioOrigin(SHA, 'failed') });
    const queued = job(failed, 'queued');
    expect(findSameAudio(db, key())).toBeNull();
    expect(rows().map((r) => (r as { id: string }).id)).toEqual([queued]);
  });

  it('sha256 이 다르면 걸리지 않는다', () => {
    job(memory(), 'done');
    expect(findSameAudio(db, key({ sha256: OTHER_SHA }))).toBeNull();
  });
});

describe('대기열과 점유', () => {
  it(`queued 와 running 합이 ${TRANSCRIPTION_QUEUE_LIMIT} 이면 넣지 못하고 attachment_busy, done 과 cancelled 는 세지 않는다`, () => {
    const id = memory();
    for (let i = 0; i < TRANSCRIPTION_QUEUE_LIMIT - 1; i++) job(id, i === 0 ? 'running' : 'queued');
    job(id, 'done');
    db.prepare(`INSERT INTO attachment_transcription_job (id, memory_id, sha256, state, spool_ext, size_bytes, duration_ms, text_budget, created_at)
      VALUES ('gone', '', '', 'cancelled', 'wav', 0, 0, 0, '2026-12-11T00:00:00.000Z')`).run();
    expect(() => assertQueueRoom(db)).not.toThrow();
    job(id, 'queued');
    expect(() => assertQueueRoom(db)).toThrow(expect.objectContaining({ code: 'attachment_busy' }));
    expect(() => job(id, 'queued')).toThrow(expect.objectContaining({ code: 'attachment_busy' }));
  });

  it('돌고 있는 행이나 자식이 남은 취소 행이 있으면 잡지 않고, 없으면 가장 오래된 행을 잡는다', () => {
    const id = memory();
    const first = job(id, 'queued');
    job(id, 'queued');
    const running = job(id, 'running');
    expect(claimNextJob(db, OWNER, 1_000)).toBeNull();

    db.prepare(`UPDATE attachment_transcription_job SET state = 'cancelled' WHERE id = ?`).run(running);
    expect(claimNextJob(db, OWNER, 1_000)).toBeNull();

    db.prepare('UPDATE attachment_transcription_job SET child = NULL WHERE id = ?').run(running);
    const claimed = claimNextJob(db, OWNER, 1_000);
    expect(claimed).toMatchObject({ id: first, state: 'running', attempts: 1, lease_owner: OWNER, lease_until: 121_000 });
    expect(claimNextJob(db, OWNER, 1_000)).toBeNull();
  });
});

describe('상태 계산', () => {
  it('행이 있으면 행 상태, 없으면 origin_source, queued 인데 행이 없으면 cancelled', () => {
    expect(transcriptionStatusOf({ transcription: 'queued' }, 'queued')).toEqual({ state: 'queued' });
    expect(transcriptionStatusOf({ transcription: 'queued' }, 'running')).toEqual({ state: 'running' });
    expect(transcriptionStatusOf({ transcription: 'done' }, 'done')).toEqual({ state: 'done' });
    expect(transcriptionStatusOf({ transcription: 'done' })).toEqual({ state: 'done' });
    expect(transcriptionStatusOf({ transcription: 'failed', transcription_error: 'attachment_conversion_timeout' })).toEqual({
      state: 'failed', error: 'attachment_conversion_timeout',
    });
    expect(transcriptionStatusOf({ transcription: 'queued' })).toEqual({ state: 'cancelled' });
    expect(transcriptionStatusOf({ transcription: 'queued' }, 'cancelled')).toEqual({ state: 'cancelled' });
  });

  it('조회용 상태 표는 기억 id 와 sha256 으로 묶고 지운 기억의 행은 걸리지 않는다', () => {
    const live = memory();
    const gone = memory();
    job(live, 'running');
    job(live, 'queued', OTHER_SHA);
    job(gone, 'queued');
    softDeleteMemoryItem(db, gone, { reason: 'test', policy: 'test' });
    const states = transcriptionJobStatesFor(db, [live, gone]);
    expect([...states.keys()]).toEqual([live]);
    expect(Object.fromEntries(states.get(live)!)).toEqual({ [SHA]: 'running', [OTHER_SHA]: 'queued' });
  });

  it('깨졌거나 모자란 프로세스 표시는 null', () => {
    expect(parseProcessMark(OWNER)).toEqual({ bootId: 'b', pidNs: 'n', pid: 4242, startTime: '1' });
    for (const bad of [null, '', '{', '{"bootId":"b","pidNs":"n","pid":1,"startTime":"1"}', '{"bootId":"b","pidNs":"n","pid":"7","startTime":"1"}']) {
      expect(parseProcessMark(bad)).toBeNull();
    }
  });
});
