import type Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dismissSupersedeCandidate } from '../supersede-apply-service.js';
import { findPartialSupersedeNotes } from '../supersede-partial-notes.js';
import { closeSupersedeTestDb, createSupersedeTestDb, insertSeedMemory, isoDaysAgo } from './supersede-test-support.js';

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const OLD_TEXT = '회의실은 3층에 있다. 프로젝터는 2대다.';
const NEW_TEXT = '회의실을 4층으로 옮겼다.';

describe('부분 대체 표시 (#1943)', () => {
  let db: Database.Database;

  beforeEach(async () => {
    db = await createSupersedeTestDb();
    insertSeedMemory(db, { id: 'old', content: OLD_TEXT, createdAt: isoDaysAgo(10) });
    insertSeedMemory(db, { id: 'new', content: NEW_TEXT, createdAt: isoDaysAgo(1) });
  });

  afterEach(() => closeSupersedeTestDb(db));

  function candidate(options: { verdict?: string; oldQuote?: string | null; newQuote?: string | null; createdAt?: string } = {}): string {
    const id = randomUUID();
    db.prepare(
      `INSERT INTO memory_supersede_candidate (
         id, old_memory_id, new_memory_id, owner_id, project_id, privacy_scope, memory_type, verdict, rationale,
         evidence_quote, old_evidence_quote, old_content_sha256, new_content_sha256, provider, model, prompt_version,
         input_hash, llm_logical_request_id, created_at
       ) VALUES (?, 'old', 'new', NULL, NULL, 'private', 'semantic', ?, '근거', ?, ?, ?, ?, 'anthropic', 'm', 'v3', ?, NULL, ?)`,
    ).run(
      id,
      options.verdict ?? 'partial',
      options.newQuote === undefined ? '회의실을 4층으로 옮겼다' : options.newQuote,
      options.oldQuote === undefined ? '회의실은 3층에 있다' : options.oldQuote,
      sha256(OLD_TEXT),
      sha256(NEW_TEXT),
      id,
      options.createdAt ?? new Date().toISOString(),
    );
    return id;
  }

  it('부분 대체 판정이 있으면 옛 기억에 새 기억 id 를 붙이고 옛 기억은 숨기지 않는다', () => {
    candidate();

    expect(findPartialSupersedeNotes(db, ['old', 'new'])).toEqual(
      new Map([['old', [{ memory_id: 'new', note: '일부 값이 new 로 바뀜' }]]]),
    );
    expect(db.prepare("SELECT superseded_by FROM memory_item WHERE id = 'old'").get()).toEqual({ superseded_by: null });
  });

  it.each([
    ['확정 판정', { verdict: 'confirmed' }],
    ['옛 글 인용 없음', { oldQuote: null }],
    ['옛 글 인용이 지금 본문에 없음', { oldQuote: '회의실은 5층에 있다' }],
    ['새 글 인용이 지금 본문에 없음', { newQuote: '회의실을 6층으로 옮겼다' }],
    ['인용이 8자 미만', { oldQuote: '3층' }],
  ])('%s 이면 표시하지 않는다', (_name, options) => {
    candidate(options);
    expect(findPartialSupersedeNotes(db, ['old']).size).toBe(0);
  });

  it('기각하면 표시가 사라진다', () => {
    const id = candidate();
    dismissSupersedeCandidate(db, { candidateId: id, actor: 'session:abc', reason: '대상이 다름' });
    expect(findPartialSupersedeNotes(db, ['old']).size).toBe(0);
  });

  it('같은 쌍을 다시 판정했으면 최신 판정만 본다', () => {
    candidate({ createdAt: '2026-12-01T00:00:00.000Z' });
    candidate({ verdict: 'compatible', createdAt: '2026-12-02T00:00:00.000Z' });
    expect(findPartialSupersedeNotes(db, ['old']).size).toBe(0);
  });

  it('새 기억이 다른 기억에 대체돼 숨었으면 표시하지 않는다', () => {
    candidate();
    insertSeedMemory(db, { id: 'newer', content: '회의실을 5층으로 옮겼다.', createdAt: isoDaysAgo(0) });
    db.prepare("UPDATE memory_item SET superseded_by = 'newer' WHERE id = 'new'").run();
    expect(findPartialSupersedeNotes(db, ['old']).size).toBe(0);
  });

  it('같은 시각의 두 판정은 id 가 큰 쪽만 최신으로 본다', () => {
    const ids = [candidate({ createdAt: '2026-12-01T00:00:00.000Z' }), candidate({ verdict: 'compatible', createdAt: '2026-12-01T00:00:00.000Z' })];
    const partialIsLatest = ids[0]! > ids[1]!;
    expect(findPartialSupersedeNotes(db, ['old']).size).toBe(partialIsLatest ? 1 : 0);
  });

  it('인용 끝의 줄바꿈은 자동 적용과 같이 떼고 본다', () => {
    candidate({ oldQuote: '회의실은 3층에 있다\n', newQuote: '\t회의실을 4층으로 옮겼다 ' });
    expect(findPartialSupersedeNotes(db, ['old']).get('old')).toEqual([{ memory_id: 'new', note: '일부 값이 new 로 바뀜' }]);
  });

  it('새 기억을 숨긴 포인터의 대상이 지워졌으면 새 기억이 다시 보이니 표시한다', () => {
    candidate();
    insertSeedMemory(db, { id: 'newer', content: '회의실을 5층으로 옮겼다.', createdAt: isoDaysAgo(0) });
    db.prepare("UPDATE memory_item SET superseded_by = 'newer' WHERE id = 'new'").run();
    db.prepare("UPDATE memory_item SET is_deleted = 1 WHERE id = 'newer'").run();
    expect(findPartialSupersedeNotes(db, ['old']).size).toBe(1);
  });

  it('새 기억이 지워졌으면 표시하지 않는다', () => {
    candidate();
    db.prepare("UPDATE memory_item SET is_deleted = 1 WHERE id = 'new'").run();
    expect(findPartialSupersedeNotes(db, ['old']).size).toBe(0);
  });
});
