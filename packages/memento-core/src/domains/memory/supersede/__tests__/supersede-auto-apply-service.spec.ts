import type Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findSupersededMemoryIds } from '../../repositories/memory-item-repository.js';
import {
  applySupersedeCandidate,
  dismissSupersedeCandidate,
  restoreSupersededMemory,
  SUPERSEDE_AUTO_APPLY_ACTOR,
} from '../supersede-apply-service.js';
import { autoApplyConfirmedCandidates } from '../supersede-auto-apply-service.js';
import { querySupersedeAutoApplied } from '../supersede-auto-applied-list.js';
import { querySupersedeCandidates } from '../../supersede/supersede-candidate-list-service.js';
import { closeSupersedeTestDb, createSupersedeTestDb, insertSeedMemory, isoDaysAgo } from './supersede-test-support.js';
import { SUPERSEDE_PROMPT_VERSION } from '../supersede-judge.js';

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const OLD_TEXT = '회의실은 3층에 있다.';
const NEW_TEXT = '회의실을 4층으로 옮겼다. 이제 4층이다.';
const QUOTE = '회의실을 4층으로 옮겼다';
const OLD_QUOTE = '회의실은 3층에 있다';

describe('확정 대체 후보 자동 적용 (#1940)', () => {
  let db: Database.Database;

  beforeEach(async () => {
    db = await createSupersedeTestDb();
    db.pragma('foreign_keys = ON');
  });

  afterEach(() => closeSupersedeTestDb(db));

  const memory = (id: string, daysAgo: number, content: string, type: 'semantic' | 'episodic' = 'semantic') =>
    insertSeedMemory(db, { id, content, createdAt: isoDaysAgo(daysAgo), type });

  function candidate(
    oldId: string,
    newId: string,
    options: { verdict?: string; quote?: string | null; oldQuote?: string | null; createdAt?: string; promptVersion?: string } = {},
  ): string {
    const read = (id: string) =>
      db.prepare('SELECT content, type FROM memory_item WHERE id = ?').get(id) as { content: string; type: string };
    const id = randomUUID();
    db.prepare(
      `INSERT INTO memory_supersede_candidate (
         id, old_memory_id, new_memory_id, owner_id, project_id, privacy_scope, memory_type, verdict,
         rationale, evidence_quote, old_evidence_quote, old_content_sha256, new_content_sha256, provider, model,
         prompt_version, input_hash, llm_logical_request_id, created_at
       ) VALUES (?, ?, ?, NULL, NULL, 'private', ?, ?, '근거', ?, ?, ?, ?, 'gemini', 'm', ?, ?, NULL, ?)`,
    ).run(
      id,
      oldId,
      newId,
      read(newId).type,
      options.verdict ?? 'confirmed',
      options.quote === undefined ? QUOTE : options.quote,
      options.oldQuote === undefined ? OLD_QUOTE : options.oldQuote,
      sha256(read(oldId).content),
      sha256(read(newId).content),
      options.promptVersion ?? SUPERSEDE_PROMPT_VERSION,
      id,
      options.createdAt ?? new Date().toISOString(),
    );
    return id;
  }

  const pointer = (id: string) =>
    (db.prepare('SELECT superseded_by FROM memory_item WHERE id = ?').get(id) as { superseded_by: string | null })
      .superseded_by;
  const hidden = (...ids: string[]) => [...findSupersededMemoryIds(db, ids)].sort();
  const events = () =>
    db
      .prepare('SELECT action, old_memory_id, new_memory_id, candidate_id, actor, reason FROM memory_supersede_event ORDER BY rowid')
      .all() as Array<{ action: string; old_memory_id: string; new_memory_id: string; candidate_id: string | null; actor: string; reason: string | null }>;

  function seedPair(): string {
    memory('old', 10, OLD_TEXT);
    memory('new', 1, NEW_TEXT);
    return candidate('old', 'new');
  }

  it('고른 뒤 같은 쌍에 새 판정이 들어오면 낡은 확정을 적용하지 않는다 (#1994)', () => {
    seedPair();
    memory('old2', 12, OLD_TEXT);
    memory('new2', 2, NEW_TEXT);
    candidate('old2', 'new2', { createdAt: '2026-01-01T00:00:00.000Z' });
    // 첫 쌍을 적용하는 순간 다른 프로세스의 스캔이 둘째 쌍을 다시 판정한 것을 흉내 낸다.
    db.exec(`CREATE TEMP TRIGGER rejudge_second AFTER INSERT ON memory_supersede_event WHEN NEW.old_memory_id = 'old' BEGIN
      INSERT INTO memory_supersede_candidate (id, old_memory_id, new_memory_id, privacy_scope, memory_type, verdict, rationale,
        old_content_sha256, new_content_sha256, provider, model, prompt_version, input_hash, created_at)
      VALUES ('rejudged', 'old2', 'new2', 'private', 'semantic', 'compatible', 'r', 'a', 'b', 'p', 'm', 'v', 'rejudged', '2026-02-01T00:00:00.000Z');
    END`);

    expect(autoApplyConfirmedCandidates(db)).toEqual({ considered: 2, applied: 1, rejected: { judged_again: 1 } });
    expect(pointer('old2')).toBeNull();
  });

  it('옛 프롬프트 판이 낸 확정은 다시 판정하기 전에는 적용하지 않는다 (#1982)', () => {
    memory('old', 10, OLD_TEXT);
    memory('new', 1, NEW_TEXT);
    candidate('old', 'new', { promptVersion: 'supersede-v3-x' });

    expect(autoApplyConfirmedCandidates(db)).toEqual({ considered: 0, applied: 0, rejected: {} });
    expect(pointer('old')).toBeNull();
  });

  it('확정이고 인용이 새 본문에 있으면 포인터를 걸고 auto 사건을 남긴다. 지우지 않는다', () => {
    const candidateId = seedPair();

    expect(autoApplyConfirmedCandidates(db)).toEqual({ considered: 1, applied: 1, rejected: {} });

    expect(pointer('old')).toBe('new');
    expect(hidden('old', 'new')).toEqual(['old']);
    expect(db.prepare("SELECT COUNT(*) AS n FROM memory_item WHERE is_deleted = 1").get()).toEqual({ n: 0 });
    expect(events()).toEqual([
      expect.objectContaining({
        action: 'applied',
        old_memory_id: 'old',
        new_memory_id: 'new',
        candidate_id: candidateId,
        actor: SUPERSEDE_AUTO_APPLY_ACTOR,
      }),
    ]);
    expect(events()[0]?.reason).toContain('자동 적용');
    expect(querySupersedeCandidates(db, { lifecycle_status: 'applied' }).candidates.map((c) => c.id)).toEqual([candidateId]);
  });

  it('자동 적용한 건을 복원하면 옛 기억이 다시 보이고 sweep 을 다시 돌려도 되살아나지 않는다', () => {
    seedPair();
    autoApplyConfirmedCandidates(db);
    expect(hidden('old')).toEqual(['old']);

    expect(restoreSupersededMemory(db, { oldMemoryId: 'old', expectedNewMemoryId: 'new', actor: 'session:abc' })).toMatchObject({
      kind: 'restored',
    });
    expect(hidden('old')).toEqual([]);
    expect(pointer('old')).toBeNull();

    expect(autoApplyConfirmedCandidates(db)).toEqual({ considered: 0, applied: 0, rejected: {} });
    expect(hidden('old')).toEqual([]);
    expect(events().map((e) => [e.action, e.actor])).toEqual([
      ['applied', SUPERSEDE_AUTO_APPLY_ACTOR],
      ['restored', 'session:abc'],
    ]);
  });

  it('사람이 적용한 건은 actor 가 session 이고 자동 적용 목록에 들지 않는다', () => {
    const candidateId = seedPair();
    applySupersedeCandidate(db, { candidateId, actor: 'session:abc', reason: 'dashboard' });

    expect(events()[0]).toMatchObject({ actor: 'session:abc', reason: 'dashboard' });
    expect(querySupersedeAutoApplied(db)).toEqual({ items: [], total_count: 0, restored_count: 0 });
  });

  it('pending, compatible, 인용 없음, 빈 인용은 자동 적용하지 않고 대기열에 남긴다', () => {
    memory('o1', 10, OLD_TEXT);
    memory('n1', 1, NEW_TEXT);
    candidate('o1', 'n1', { verdict: 'pending' });
    candidate('o1', 'n1', { verdict: 'compatible' });
    candidate('o1', 'n1', { quote: null });
    candidate('o1', 'n1', { quote: '   ' });

    expect(autoApplyConfirmedCandidates(db)).toMatchObject({ considered: 0, applied: 0 });
    expect(pointer('o1')).toBeNull();
    expect(events()).toEqual([]);
  });

  it('인용이 새 본문에 없으면 적용 시점에 거절하고, 너무 짧은 인용은 후보로 고르지 않는다', () => {
    memory('o1', 10, OLD_TEXT);
    memory('n1', 1, NEW_TEXT);
    memory('o2', 10, OLD_TEXT);
    memory('n2', 1, NEW_TEXT);
    const missing = candidate('o1', 'n1');
    db.prepare('UPDATE memory_supersede_candidate SET evidence_quote = ? WHERE id = ?').run('본문에 없는 문장입니다', missing);
    const tooShort = candidate('o2', 'n2');
    db.prepare('UPDATE memory_supersede_candidate SET evidence_quote = ? WHERE id = ?').run('4층', tooShort);

    expect(autoApplyConfirmedCandidates(db)).toEqual({ considered: 1, applied: 0, rejected: { evidence_missing: 1 } });
    expect([pointer('o1'), pointer('o2')]).toEqual([null, null]);
    expect(events()).toEqual([]);
  });

  it('옛 글 쪽 인용이 없거나 옛 본문에 없으면 적용하지 않는다 (#1943)', () => {
    memory('o1', 10, OLD_TEXT);
    memory('n1', 1, NEW_TEXT);
    memory('o2', 10, OLD_TEXT);
    memory('n2', 1, NEW_TEXT);
    candidate('o1', 'n1', { oldQuote: null });
    candidate('o2', 'n2', { oldQuote: '회의실은 5층에 있다' });

    expect(autoApplyConfirmedCandidates(db)).toEqual({ considered: 1, applied: 0, rejected: { evidence_missing: 1 } });
    expect([pointer('o1'), pointer('o2')]).toEqual([null, null]);
  });

  it('옛 글에 인용 밖의 다른 사실이 새 글에 없으면 적용하지 않는다 (#1943)', () => {
    memory('o1', 10, `${OLD_TEXT} 프로젝터는 2대이고 예약은 사내 메신저로 받는다.`);
    memory('n1', 1, NEW_TEXT);
    memory('o2', 10, `${OLD_TEXT} 예약은 사내 메신저로 받는다.`);
    memory('n2', 1, `${NEW_TEXT} 예약은 사내 메신저로 받는다.`);
    candidate('o1', 'n1');
    candidate('o2', 'n2');

    expect(autoApplyConfirmedCandidates(db)).toEqual({ considered: 2, applied: 1, rejected: { old_facts_outside_quote: 1 } });
    expect([pointer('o1'), pointer('o2')]).toEqual([null, 'n2']);
  });

  it('같은 쌍을 다시 판정했으면 최신 판정만 본다 (#1943)', () => {
    memory('o1', 10, OLD_TEXT);
    memory('n1', 1, NEW_TEXT);
    candidate('o1', 'n1', { createdAt: '2026-12-01T00:00:00.000Z' });
    candidate('o1', 'n1', { verdict: 'compatible', createdAt: '2026-12-02T00:00:00.000Z' });

    expect(autoApplyConfirmedCandidates(db)).toMatchObject({ considered: 0, applied: 0 });
    expect(querySupersedeCandidates(db, { verdict: 'confirmed' }).candidates).toEqual([]);
    expect(querySupersedeCandidates(db, { verdict: 'compatible' }).candidates).toHaveLength(1);
  });

  it('partial 판정은 자동 적용하지 않는다 (#1943)', () => {
    memory('o1', 10, OLD_TEXT);
    memory('n1', 1, NEW_TEXT);
    candidate('o1', 'n1', { verdict: 'partial' });

    expect(autoApplyConfirmedCandidates(db)).toMatchObject({ considered: 0, applied: 0 });
    expect(pointer('o1')).toBeNull();
  });

  it('판정 뒤 본문이 바뀌었으면 거절한다', () => {
    seedPair();
    db.prepare("UPDATE memory_item SET content = ? WHERE id = 'new'").run(`${NEW_TEXT} 수정함.`);

    expect(autoApplyConfirmedCandidates(db)).toEqual({ considered: 1, applied: 0, rejected: { input_changed: 1 } });
  });

  it('기각한 후보와 삭제된 기억의 후보는 건드리지 않는다', () => {
    const dismissed = seedPair();
    dismissSupersedeCandidate(db, { candidateId: dismissed, actor: 'session:abc', reason: '오판정' });
    memory('o2', 10, OLD_TEXT);
    memory('n2', 1, NEW_TEXT);
    candidate('o2', 'n2');
    db.prepare("UPDATE memory_item SET is_deleted = 1 WHERE id = 'n2'").run();

    expect(autoApplyConfirmedCandidates(db)).toMatchObject({ considered: 0, applied: 0 });
    expect([pointer('old'), pointer('o2')]).toEqual([null, null]);
  });

  it('같은 옛 기억에 확정이 여럿이면 가장 최근 새 기억이 포인터를 갖고 나머지는 대기열에 남는다', () => {
    memory('old', 30, OLD_TEXT);
    memory('mid', 10, '회의실을 4층으로 옮겼다. 중간 값.');
    memory('latest', 1, '회의실을 5층으로 옮겼다. 마지막 값.');
    candidate('old', 'mid');
    candidate('old', 'latest', { quote: '회의실을 5층으로 옮겼다' });

    expect(autoApplyConfirmedCandidates(db)).toEqual({ considered: 2, applied: 1, rejected: { already_superseded: 1 } });
    expect(pointer('old')).toBe('latest');
  });

  it('episodic 후보는 includeEpisodic 일 때만 적용한다', () => {
    memory('eo', 10, OLD_TEXT, 'episodic');
    memory('en', 1, NEW_TEXT, 'episodic');
    candidate('eo', 'en');

    expect(autoApplyConfirmedCandidates(db)).toEqual({ considered: 0, applied: 0, rejected: {} });
    expect(pointer('eo')).toBeNull();

    expect(autoApplyConfirmedCandidates(db, { includeEpisodic: true })).toMatchObject({ considered: 1, applied: 1 });
    expect(pointer('eo')).toBe('en');
  });

  it('한 번에 50건까지만 적용하고 나머지는 다음 sweep 이 맡는다', () => {
    for (let i = 0; i < 52; i += 1) {
      memory(`o${i}`, 10, `${OLD_TEXT} ${i}`);
      memory(`n${i}`, 1, `${NEW_TEXT} ${i}`);
      candidate(`o${i}`, `n${i}`);
    }

    expect(autoApplyConfirmedCandidates(db)).toMatchObject({ considered: 50, applied: 50 });
    expect(autoApplyConfirmedCandidates(db)).toMatchObject({ considered: 2, applied: 2 });
  });

  it('두 번째 sweep 은 이미 적용한 후보를 다시 적용하지 않는다', () => {
    seedPair();
    autoApplyConfirmedCandidates(db);

    expect(autoApplyConfirmedCandidates(db)).toEqual({ considered: 0, applied: 0, rejected: {} });
    expect(events()).toHaveLength(1);
  });

  it('자동 적용 목록은 기간으로 거르고 복원한 건에 restored_at 을 붙인다', () => {
    seedPair();
    memory('o2', 10, OLD_TEXT);
    memory('n2', 1, NEW_TEXT);
    candidate('o2', 'n2');
    autoApplyConfirmedCandidates(db);
    restoreSupersededMemory(db, { oldMemoryId: 'o2', expectedNewMemoryId: 'n2', actor: 'session:abc' });

    const all = querySupersedeAutoApplied(db);
    expect(all.total_count).toBe(2);
    expect(all.restored_count).toBe(1);
    expect(all.items.map((i) => [i.old_memory_id, i.restored_at !== null])).toEqual(
      expect.arrayContaining([['old', false], ['o2', true]]),
    );
    expect(all.items[0]).toMatchObject({ evidence_quote: QUOTE, provider: 'gemini' });
    expect(all.items[0]?.old_content_preview.length).toBeLessThanOrEqual(200);

    const future = new Date(Date.now() + 86_400_000).toISOString();
    expect(querySupersedeAutoApplied(db, { from: future })).toEqual({ items: [], total_count: 0, restored_count: 0 });
    expect(querySupersedeAutoApplied(db, { to: future }).total_count).toBe(2);
    expect(querySupersedeAutoApplied(db, { limit: 1 }).items).toHaveLength(1);
  });

  describe('첨부 기억 제외 (#1937 4.5)', () => {
    const ATTACHMENTS = JSON.stringify({
      attachments: [{ kind: 'image', sha256: 'a'.repeat(64), size_bytes: 10, path: 'a.png', converter: 'ocr', caller_description: false }],
    });
    const setOrigin = (id: string, value: string | null) =>
      db.prepare('UPDATE memory_item SET origin_source = ? WHERE id = ?').run(value, id);
    const candidateCount = (oldId: string) =>
      (db.prepare('SELECT COUNT(*) AS n FROM memory_supersede_candidate WHERE old_memory_id = ? AND dismissed_at IS NULL').get(oldId) as { n: number }).n;

    it.each([
      ['옛 기억', 'old'],
      ['새 기억', 'new'],
    ])('%s 이 첨부 기억이면 자동 적용하지 않고 후보로 남긴다', (_label, side) => {
      seedPair();
      setOrigin(side, ATTACHMENTS);

      expect(autoApplyConfirmedCandidates(db)).toEqual({ considered: 0, applied: 0, rejected: {} });

      expect(pointer('old')).toBeNull();
      expect(candidateCount('old')).toBe(1);
      expect(events()).toEqual([]);
    });

    it('origin_source 가 JSON 이 아닌 행이 있어도 다른 후보의 자동 적용은 계속된다', () => {
      seedPair();
      memory('o2', 10, OLD_TEXT);
      memory('n2', 1, NEW_TEXT);
      candidate('o2', 'n2');
      setOrigin('old', '그냥 글자 {not json');
      setOrigin('n2', null);
      setOrigin('o2', ATTACHMENTS);

      expect(autoApplyConfirmedCandidates(db)).toEqual({ considered: 1, applied: 1, rejected: {} });

      expect(pointer('old')).toBe('new');
      expect(pointer('o2')).toBeNull();
    });

    it('attachments 칸이 없는 JSON origin_source 는 자동 적용한다', () => {
      seedPair();
      setOrigin('old', JSON.stringify({ reflexion: { state: 'x' } }));

      expect(autoApplyConfirmedCandidates(db).applied).toBe(1);
    });
  });
});
