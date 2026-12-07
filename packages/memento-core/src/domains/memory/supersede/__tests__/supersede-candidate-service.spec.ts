import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SUPERSEDE_PROMPT_VERSION } from '../supersede-judge.js';
import { dismissSupersedeCandidate } from '../supersede-apply-service.js';
import { SupersedeCandidateService } from '../supersede-candidate-service.js';
import { resolveSupersedeMaxPairs } from '../../../../shared/config/index.js';
import { embeddingColumnToNumbers } from '../../../../shared/utils/embedding-serialization.js';
import { cosineSimilarity } from '../../../../shared/utils/vector-math.js';
import {
  closeSupersedeTestDb,
  createSupersedeTestDb,
  fakeChatPort,
  insertSeedMemory,
  isoDaysAgo,
  judgeReply,
  type FakeChatPort,
} from './supersede-test-support.js';

const OLD_AT = isoDaysAgo(10);
const NEW_AT = isoDaysAgo(1);
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

interface CandidateRow {
  id: string;
  old_memory_id: string;
  new_memory_id: string;
  verdict: string;
  rationale: string;
  evidence_quote: string | null;
  old_evidence_quote: string | null;
  old_content_sha256: string;
  new_content_sha256: string;
  provider: string;
  model: string;
  prompt_version: string;
  input_hash: string;
  llm_logical_request_id: string | null;
}

describe('SupersedeCandidateService (#1548)', () => {
  let db: Database.Database;

  beforeEach(async () => {
    db = await createSupersedeTestDb();
  });

  afterEach(() => closeSupersedeTestDb(db));

  const candidates = () =>
    db.prepare('SELECT * FROM memory_supersede_candidate ORDER BY old_memory_id, new_memory_id').all() as CandidateRow[];
  const logicalRows = () =>
    db.prepare('SELECT feature, final_path, final_reason, logical_request_id, run_id FROM llm_usage_logical ORDER BY rowid').all() as Array<{
      feature: string;
      final_path: string;
      final_reason: string | null;
      logical_request_id: string;
      run_id: string | null;
    }>;
  const service = (port: FakeChatPort | null) =>
    new SupersedeCandidateService({ db, port, model: 'test-model' });
  const seedPair = () => {
    insertSeedMemory(db, { id: 'old', content: '회의실은 3층이다.', createdAt: OLD_AT });
    insertSeedMemory(db, { id: 'new', content: '회의실을 4층으로 옮겼다.', createdAt: NEW_AT, vec: [0.9, 0.1, 0] });
  };
  const seedThreePairs = () => {
    insertSeedMemory(db, { id: 'o1', content: 'o1 본문', createdAt: OLD_AT });
    insertSeedMemory(db, { id: 'n1', content: 'n1 본문', createdAt: isoDaysAgo(2), vec: [0.95, 0.05, 0] });
    insertSeedMemory(db, { id: 'n2', content: 'n2 본문', createdAt: isoDaysAgo(1), vec: [0.9, 0.1, 0] });
  };

  it('confirmed 판정이어도 memory_item, memory_relation, memory_link 를 바꾸지 않는다', async () => {
    seedPair();
    const snapshot = () => ({
      items: db.prepare('SELECT * FROM memory_item ORDER BY id').all(),
      relations: db.prepare('SELECT * FROM memory_relation ORDER BY id').all(),
      links: db.prepare('SELECT * FROM memory_link ORDER BY id').all(),
    });
    const before = snapshot();

    const result = await service(
      fakeChatPort(() => judgeReply('confirmed', '층이 바뀌었다', '4층으로 옮겼다', '3층이다')),
    ).scan({ runId: 'run-1' });

    expect(result.byVerdict.confirmed).toBe(1);
    expect(candidates()).toHaveLength(1);
    expect(snapshot()).toEqual(before);
  });

  it('후보 행에 입력 해시, 본문 sha256, 모델, 프롬프트 버전, 근거, logical 요청 id 를 남긴다', async () => {
    seedPair();
    await service(fakeChatPort(() => judgeReply('confirmed', '층이 바뀌었다', '4층으로 옮겼다', '3층이다'))).scan({
      runId: 'run-1',
    });

    const [row] = candidates();
    expect(row).toMatchObject({
      old_memory_id: 'old',
      new_memory_id: 'new',
      verdict: 'confirmed',
      rationale: '층이 바뀌었다',
      evidence_quote: '4층으로 옮겼다',
      old_evidence_quote: '3층이다',
      old_content_sha256: sha256('회의실은 3층이다.'),
      new_content_sha256: sha256('회의실을 4층으로 옮겼다.'),
      provider: 'gemini',
      model: 'test-model',
      prompt_version: SUPERSEDE_PROMPT_VERSION,
    });
    expect(row!.input_hash).toMatch(/^[0-9a-f]{64}$/);
    const [logical] = logicalRows();
    expect(logical).toMatchObject({ feature: 'supersede_judge', final_path: 'llm', run_id: 'run-1' });
    expect(row!.llm_logical_request_id).toBe(logical!.logical_request_id);
  });

  it('인용이 본문의 부분 문자열이 아니면 NULL 로 저장하고 확정을 pending 으로 내린다 (#1943)', async () => {
    seedPair();
    await service(fakeChatPort(() => judgeReply('confirmed', '근거', '5층으로 옮겼다', '3층이다'))).scan({ runId: 'run-1' });
    expect(candidates()[0]).toMatchObject({ verdict: 'pending', evidence_quote: null, old_evidence_quote: '3층이다' });
  });

  it('재판정 표시가 있는 옛 판정은 남은 예산 안에서 한 번 다시 판정한다 (#1943)', async () => {
    insertSeedMemory(db, { id: 'lo', content: '회의실은 3층이다.', createdAt: isoDaysAgo(40) });
    insertSeedMemory(db, { id: 'ln', content: '회의실을 4층으로 옮겼다.', createdAt: isoDaysAgo(30), vec: [0.9, 0.1, 0] });
    db.prepare(
      `INSERT INTO memory_supersede_candidate (
         id, old_memory_id, new_memory_id, owner_id, project_id, privacy_scope, memory_type, verdict, rationale,
         evidence_quote, old_content_sha256, new_content_sha256, provider, model, prompt_version, input_hash,
         llm_logical_request_id, created_at, rejudge_requested_at
       ) VALUES ('legacy', 'lo', 'ln', NULL, NULL, 'private', 'semantic', 'pending', '[v2 확정, #1943 재판정 대기] 옛 근거',
                 NULL, ?, ?, 'gemini', 'old-model', 'supersede-v2-x', 'legacy-hash', NULL, ?, ?)`,
    ).run(sha256('회의실은 3층이다.'), sha256('회의실을 4층으로 옮겼다.'), isoDaysAgo(20), isoDaysAgo(1));
    const port = fakeChatPort(() => judgeReply('confirmed', '층이 바뀌었다', '4층으로 옮겼다', '3층이다'));

    const first = await service(port).scan({ runId: 'run-1' });
    const second = await service(port).scan({ runId: 'run-2' });

    expect(port.calls).toHaveLength(1);
    expect(first).toMatchObject({ pairsConsidered: 0, judged: 1, rejudged: 1, byVerdict: { confirmed: 1 } });
    expect(second).toMatchObject({ judged: 0, rejudged: 0 });
    const rows = candidates().filter((row) => row.old_memory_id === 'lo');
    expect(rows.map((row) => [row.verdict, row.prompt_version])).toEqual(
      expect.arrayContaining([
        ['pending', 'supersede-v2-x'],
        ['confirmed', SUPERSEDE_PROMPT_VERSION],
      ]),
    );
  });

  it('재판정은 run 예산(maxPairs)을 넘지 않고, 본문이 바뀐 옛 판정은 건너뛴다 (#1943)', async () => {
    for (const [i, changed] of [[1, false], [2, true], [3, false]] as const) {
      insertSeedMemory(db, { id: `lo${i}`, content: `옛 ${i}`, createdAt: isoDaysAgo(40) });
      insertSeedMemory(db, { id: `ln${i}`, content: `새 ${i}`, createdAt: isoDaysAgo(30) });
      db.prepare(
        `INSERT INTO memory_supersede_candidate (
           id, old_memory_id, new_memory_id, owner_id, project_id, privacy_scope, memory_type, verdict, rationale,
           evidence_quote, old_content_sha256, new_content_sha256, provider, model, prompt_version, input_hash,
           llm_logical_request_id, created_at, rejudge_requested_at
         ) VALUES (?, ?, ?, NULL, NULL, 'private', 'semantic', 'pending', 'r', NULL, ?, ?, 'gemini', 'm', 'v2', ?, NULL, ?, ?)`,
      ).run(`legacy${i}`, `lo${i}`, `ln${i}`, sha256(changed ? '다른 본문' : `옛 ${i}`), sha256(`새 ${i}`), `h${i}`, isoDaysAgo(20 - i), isoDaysAgo(1));
    }
    const port = fakeChatPort(() => judgeReply('compatible'));

    const summary = await service(port).scan({ runId: 'run-1', maxPairs: 1 });

    expect(summary).toMatchObject({ rejudged: 1, judged: 1 });
    const again = await service(port).scan({ runId: 'run-2', maxPairs: 5 });
    expect(again).toMatchObject({ rejudged: 1 });
    expect(port.calls).toHaveLength(2);
    expect(db.prepare("SELECT rejudge_requested_at FROM memory_supersede_candidate WHERE id = 'legacy2'").get()).toEqual({
      rejudge_requested_at: null,
    });
  });

  it('옛 판이 낸 미적용 확정만 남은 예산 안에서 다시 판정하고, 본문이 바뀐 행이 예산을 막지 않는다 (#1982)', async () => {
    const cases = [
      { i: 1, verdict: 'confirmed', version: 'supersede-v3-x' },
      { i: 2, verdict: 'confirmed', version: 'supersede-v3-x', changed: true },
      { i: 3, verdict: 'confirmed', version: 'supersede-v3-x', dismissed: true },
      { i: 4, verdict: 'confirmed', version: 'supersede-v3-x', applied: true },
      { i: 5, verdict: 'pending', version: 'supersede-v3-x' },
      { i: 6, verdict: 'confirmed', version: SUPERSEDE_PROMPT_VERSION },
      // 자동 적용이 건드리지 않는 쌍: 지워진 새 기억, 범위가 바뀐 옛 기억, 이미 대체됨, 첨부, episodic
      { i: 7, verdict: 'confirmed', version: 'supersede-v3-x', after: "UPDATE memory_item SET is_deleted = 1 WHERE id = 'ln7'" },
      { i: 8, verdict: 'confirmed', version: 'supersede-v3-x', after: "UPDATE memory_item SET project_id = 'p' WHERE id = 'lo8'" },
      { i: 9, verdict: 'confirmed', version: 'supersede-v3-x', after: "UPDATE memory_item SET superseded_by = 'ln1' WHERE id = 'lo9'" },
      { i: 10, verdict: 'confirmed', version: 'supersede-v3-x', after: `UPDATE memory_item SET origin_source = '{"attachments":[]}' WHERE id = 'ln10'` },
      { i: 11, verdict: 'confirmed', version: 'supersede-v3-x', after: "UPDATE memory_item SET type = 'episodic' WHERE id IN ('lo11', 'ln11'); UPDATE memory_supersede_candidate SET memory_type = 'episodic' WHERE id = 'c11'" },
    ];
    for (const { i, verdict, version, changed, dismissed, applied, after } of cases) {
      insertSeedMemory(db, { id: `lo${i}`, content: `옛 ${i}`, createdAt: isoDaysAgo(40) });
      insertSeedMemory(db, { id: `ln${i}`, content: `새 ${i}`, createdAt: isoDaysAgo(30) });
      db.prepare(
        `INSERT INTO memory_supersede_candidate (
           id, old_memory_id, new_memory_id, owner_id, project_id, privacy_scope, memory_type, verdict, rationale,
           evidence_quote, old_content_sha256, new_content_sha256, provider, model, prompt_version, input_hash,
           llm_logical_request_id, created_at, dismissed_at
         ) VALUES (?, ?, ?, NULL, NULL, 'private', 'semantic', ?, 'r', NULL, ?, ?, 'gemini', 'm', ?, ?, NULL, ?, ?)`,
      ).run(`c${i}`, `lo${i}`, `ln${i}`, verdict, sha256(changed ? '다른 본문' : `옛 ${i}`), sha256(`새 ${i}`), version, `h${i}`, isoDaysAgo(10 + i), dismissed ? isoDaysAgo(1) : null);
      if (after) db.exec(after);
      if (applied) {
        db.prepare(
          `INSERT INTO memory_supersede_event (id, action, old_memory_id, new_memory_id, candidate_id, actor, old_content_sha256, new_content_sha256, created_at)
           VALUES (?, 'applied', ?, ?, ?, 'op', 'a', 'b', ?)`,
        ).run(`e${i}`, `lo${i}`, `ln${i}`, `c${i}`, isoDaysAgo(1));
      }
    }
    // c2(본문 바뀜)가 c1 보다 최근 행이 아니어도, 순서와 상관없이 예산 1 은 판정할 수 있는 행에 간다.
    db.prepare("UPDATE memory_supersede_candidate SET created_at = ? WHERE id = 'c2'").run(isoDaysAgo(2));
    const port = fakeChatPort(() => judgeReply('compatible'));

    const autoApply = { includeEpisodic: false };
    expect(await service(port).scan({ runId: 'run-0' })).toMatchObject({ rejudged: 0 });
    expect(port.calls).toHaveLength(0);

    const first = await service(port).scan({ runId: 'run-1', maxPairs: 1, autoApply });
    const second = await service(port).scan({ runId: 'run-2', maxPairs: 5, autoApply });

    expect(first).toMatchObject({ rejudged: 1, judged: 1 });
    expect(second).toMatchObject({ rejudged: 0, judged: 0 });
    expect(candidates().filter((row) => row.prompt_version === SUPERSEDE_PROMPT_VERSION && row.verdict === 'compatible').map((row) => row.old_memory_id)).toEqual(['lo1']);
  });

  it('지금 판의 판정이 이미 있는 쌍은 나중 행이 다른 판이어도 다시 부르지 않는다 (#1982)', async () => {
    insertSeedMemory(db, { id: 'ro', content: '옛', createdAt: isoDaysAgo(40) });
    insertSeedMemory(db, { id: 'rn', content: '새', createdAt: isoDaysAgo(30) });
    const insert = db.prepare(
      `INSERT INTO memory_supersede_candidate (
         id, old_memory_id, new_memory_id, owner_id, project_id, privacy_scope, memory_type, verdict, rationale,
         old_content_sha256, new_content_sha256, provider, model, prompt_version, input_hash, created_at
       ) VALUES (?, 'ro', 'rn', NULL, NULL, 'private', 'semantic', 'confirmed', 'r', ?, ?, 'gemini', 'm', ?, ?, ?)`,
    );
    insert.run('current', sha256('옛'), sha256('새'), SUPERSEDE_PROMPT_VERSION, 'a', isoDaysAgo(9));
    insert.run('later', sha256('옛'), sha256('새'), 'supersede-v9-x', 'b', isoDaysAgo(1));
    const port = fakeChatPort(() => judgeReply('compatible'));

    expect(await service(port).scan({ runId: 'run-1', autoApply: { includeEpisodic: false } })).toMatchObject({ rejudged: 0 });
    expect(port.calls).toHaveLength(0);
  });

  it('같은 내용을 다시 scan 하면 judge 를 부르지 않고, 새 기억 본문이 바뀌면 다시 판정한다', async () => {
    seedPair();
    const port = fakeChatPort(() => judgeReply('pending'));
    const svc = service(port);

    await svc.scan({ runId: 'run-1' });
    const second = await svc.scan({ runId: 'run-2' });

    expect(port.calls).toHaveLength(1);
    expect(second).toMatchObject({ judged: 0, skippedDuplicate: 1 });
    expect(candidates()).toHaveLength(1);

    db.prepare(`UPDATE memory_item SET content = ? WHERE id = 'new'`).run('회의실을 5층으로 옮겼다.');
    await svc.scan({ runId: 'run-3' });

    expect(port.calls).toHaveLength(2);
    expect(candidates()).toHaveLength(2);
  });

  it('제공자를 바꿔도 본문이 같은 쌍은 다시 판정하지 않는다 (#1840)', async () => {
    seedPair();
    await service(fakeChatPort(() => judgeReply('compatible'))).scan({ runId: 'run-1' });

    const claude = { ...fakeChatPort(() => judgeReply('confirmed')), provider: 'anthropic' as const };
    const second = await new SupersedeCandidateService({ db, port: claude, model: 'claude-haiku-5-5' }).scan({
      runId: 'run-2',
    });

    expect(second).toMatchObject({ judged: 0, skippedDuplicate: 1 });
    expect(claude.calls).toHaveLength(0);
    expect(candidates()).toHaveLength(1);
  });

  it('새 기억의 범위가 바뀌면 본문이 같아도 다시 판정한다 (#1840)', async () => {
    seedPair();
    const port = fakeChatPort(() => judgeReply('compatible'));
    await service(port).scan({ runId: 'run-1' });

    db.prepare(`UPDATE memory_item SET project_id = 'other-project' WHERE id IN ('old', 'new')`).run();
    const second = await service(port).scan({ runId: 'run-2' });

    expect(second).toMatchObject({ judged: 1 });
    expect(port.calls).toHaveLength(2);
  });

  it('연속 3번 실패하면 남은 쌍을 다음 스캔에 넘기고 멈춘다 (#1840)', async () => {
    const at = isoDaysAgo(1);
    for (let i = 0; i < 4; i += 1) {
      insertSeedMemory(db, { id: `old-${i}`, content: `옛 기억 ${i}`, createdAt: OLD_AT });
      insertSeedMemory(db, { id: `new-${i}`, content: `새 기억 ${i}`, createdAt: at });
    }
    const port = fakeChatPort(() => new Error('529 overloaded_error'));

    const summary = await service(port).scan({ runId: 'run-1' });

    expect(port.calls).toHaveLength(3);
    expect(summary).toMatchObject({ status: 'deferred', failed: 3, judged: 0 });
  });

  it('maxPairs 를 주지 않으면 한 번에 20쌍까지 판정한다 (#1840)', async () => {
    const at = isoDaysAgo(1);
    for (let i = 0; i < 22; i += 1) {
      insertSeedMemory(db, { id: `old-${i}`, content: `옛 기억 ${i}`, createdAt: OLD_AT });
      insertSeedMemory(db, { id: `new-${i}`, content: `새 기억 ${i}`, createdAt: at });
    }
    const port = fakeChatPort(() => judgeReply('compatible'));

    const summary = await service(port).scan({ runId: 'run-1' });

    expect(summary.pairsConsidered).toBeGreaterThan(20);
    expect(port.calls).toHaveLength(20);
  });

  it('거절한 (old,new) 쌍은 내용이 같으면 모델만 바뀌어도 다시 후보로 만들지 않고 skippedDismissed 로 센다', async () => {
    seedPair();
    const portA = fakeChatPort(() => judgeReply('confirmed', '층이 바뀌었다'));
    await new SupersedeCandidateService({ db, port: portA, model: 'model-a' }).scan({ runId: 'run-1' });
    const [row] = candidates();
    dismissSupersedeCandidate(db, { candidateId: row!.id, actor: 'op', reason: '아님' });

    const portB = fakeChatPort(() => judgeReply('confirmed', '층이 바뀌었다'));
    const second = await new SupersedeCandidateService({ db, port: portB, model: 'model-b' }).scan({
      runId: 'run-2',
    });

    expect(second).toMatchObject({ judged: 0, skippedDismissed: 1, skippedDuplicate: 0 });
    expect(candidates()).toHaveLength(1);
    expect(portB.calls).toHaveLength(0);
  });

  it('거절 뒤 old 또는 new 내용이 바뀌면 다시 판정하고, 내용이 같으면 건너뛴다 (#1665)', async () => {
    seedPair();
    const port = fakeChatPort(() => judgeReply('confirmed', '층이 바뀌었다'));
    const svc = service(port);
    await svc.scan({ runId: 'run-1' });
    dismissSupersedeCandidate(db, { candidateId: candidates()[0]!.id, actor: 'op', reason: '아님' });

    const sameContent = await svc.scan({ runId: 'run-2' });
    expect(sameContent).toMatchObject({ judged: 0, skippedDismissed: 1, skippedDuplicate: 0 });
    expect(port.calls).toHaveLength(1);

    db.prepare(`UPDATE memory_item SET content = ? WHERE id = 'old'`).run('회의실은 2층이다.');
    const afterOldChange = await svc.scan({ runId: 'run-3' });
    expect(afterOldChange).toMatchObject({ judged: 1, skippedDismissed: 0 });
    expect(port.calls).toHaveLength(2);
    expect(candidates()).toHaveLength(2);

    const openId = (
      db.prepare('SELECT id FROM memory_supersede_candidate WHERE dismissed_at IS NULL').get() as { id: string }
    ).id;
    dismissSupersedeCandidate(db, { candidateId: openId, actor: 'op', reason: '또 아님' });
    db.prepare(`UPDATE memory_item SET content = ? WHERE id = 'new'`).run('회의실을 5층으로 옮겼다.');
    const afterNewChange = await svc.scan({ runId: 'run-4' });
    expect(afterNewChange).toMatchObject({ judged: 1, skippedDismissed: 0 });
    expect(port.calls).toHaveLength(3);
    expect(candidates()).toHaveLength(3);
  });

  it('owner, project, privacy_scope, type, 임베딩 모델이 다르거나 cosine 이 0.65 미만이면 쌍으로 만들지 않는다', async () => {
    insertSeedMemory(db, { id: 'new', content: 'NEW', createdAt: NEW_AT, ownerId: 'o1', projectId: 'p1', vec: [1, 0, 0] });
    const same = { ownerId: 'o1', projectId: 'p1', createdAt: OLD_AT };
    insertSeedMemory(db, { id: 'ok', content: 'ok', ...same });
    insertSeedMemory(db, { id: 'near-edge', content: 'edge', ...same, vec: [0.7, 0.7141428, 0] });
    insertSeedMemory(db, { id: 'below', content: 'below', ...same, vec: [0.6, 0.8, 0] });
    insertSeedMemory(db, { id: 'orthogonal', content: 'orth', ...same, vec: [0, 1, 0] });
    insertSeedMemory(db, { id: 'other-owner', content: 'x', ...same, ownerId: 'o2' });
    insertSeedMemory(db, { id: 'null-owner', content: 'x', ...same, ownerId: null });
    insertSeedMemory(db, { id: 'other-project', content: 'x', ...same, projectId: 'p2' });
    insertSeedMemory(db, { id: 'other-scope', content: 'x', ...same, privacyScope: 'team' });
    insertSeedMemory(db, { id: 'other-type', content: 'x', ...same, type: 'episodic' });
    insertSeedMemory(db, { id: 'other-model', content: 'x', ...same, model: 'm2' });
    const port = fakeChatPort(() => judgeReply('compatible'));

    const result = await service(port).scan({ runId: 'run-1' });

    expect(candidates().map((c) => c.old_memory_id)).toEqual(['near-edge', 'ok']);
    expect(port.calls).toHaveLength(2);
    expect(result.pairsConsidered).toBe(2);
  });

  describe('출처 (#1622)', () => {
    const USER = { tool: 'remember', caller: 'user' };
    const CONSOLIDATION = { tool: 'sleep-consolidation', caller: 'system' };
    const LEGACY_CONSOLIDATION = { tool: 'sleep-consolidation', context: { merge_resummarize: true } };
    const directive = '(2026-10-18) 모든 개발 건은 poteto-mode 로 진행한다. 착수 전 ~/.claude/skills/poteto-mode/SKILL.md 를 끝까지 읽는다.';
    const summary =
      'poteto 개발은 playbooks/ 의 플레이북 단계를 따른다. 2026-10-24 기준 Codex 환경에 ~/.codex/skills/poteto-mode 가 설치되었다.';

    const pairedOldIds = async () => {
      const port = fakeChatPort(() => judgeReply('confirmed', '경로가 바뀌었다'));
      const result = await service(port).scan({ runId: 'run-1' });
      return { oldIds: candidates().map((c) => c.old_memory_id), calls: port.calls.length, result };
    };

    it.each([
      ['caller=system', CONSOLIDATION],
      ['caller 없는 merge_resummarize', LEGACY_CONSOLIDATION],
    ])('consolidation 요약(%s)은 사용자가 남긴 지침과 짝짓지 않는다', async (_name, originSource) => {
      insertSeedMemory(db, { id: 'directive', content: directive, createdAt: OLD_AT, originSource: USER });
      insertSeedMemory(db, { id: 'summary', content: summary, createdAt: NEW_AT, vec: [0.9, 0.1, 0], originSource });

      const { oldIds, calls, result } = await pairedOldIds();

      expect(oldIds).toEqual([]);
      expect(calls).toBe(0);
      expect(result.pairsConsidered).toBe(0);
    });

    it('사용자 기억이 요약을, 요약이 요약이나 출처 미상 기억을 대체하는 쌍은 판정한다', async () => {
      insertSeedMemory(db, { id: 'old-summary', content: summary, createdAt: isoDaysAgo(12), originSource: CONSOLIDATION });
      insertSeedMemory(db, { id: 'old-unknown', content: '출처 없는 옛 기억', createdAt: isoDaysAgo(11) });
      insertSeedMemory(db, { id: 'new-user', content: directive, createdAt: isoDaysAgo(2), vec: [0.9, 0.1, 0], originSource: USER });
      insertSeedMemory(db, { id: 'new-summary', content: `${summary} 갱신`, createdAt: NEW_AT, vec: [0.95, 0.05, 0], originSource: CONSOLIDATION });

      await service(fakeChatPort(() => judgeReply('compatible'))).scan({ runId: 'run-1' });

      expect(candidates().map((c) => [c.old_memory_id, c.new_memory_id])).toEqual([
        ['old-summary', 'new-summary'],
        ['old-summary', 'new-user'],
        ['old-unknown', 'new-summary'],
        ['old-unknown', 'new-user'],
      ]);
    });
  });

  it('임베딩이 없는 기억은 쌍에서 빼고 개수를 보고한다', async () => {
    insertSeedMemory(db, { id: 'old', content: 'old', createdAt: OLD_AT, vec: null });
    insertSeedMemory(db, { id: 'new', content: 'new', createdAt: NEW_AT });
    const port = fakeChatPort(() => judgeReply('compatible'));

    const result = await service(port).scan({ runId: 'run-1' });

    expect(port.calls).toHaveLength(0);
    expect(result).toMatchObject({ status: 'completed', pairsConsidered: 0, skippedNoEmbedding: 1 });
  });

  it('429 를 받으면 그 run 을 즉시 멈추고 deferred 로 기록하며, 다음 run 이 남은 쌍을 판정한다', async () => {
    seedThreePairs();
    const limited = fakeChatPort(() => new Error('429 rate limit exceeded'));

    const first = await service(limited).scan({ runId: 'run-1' });

    expect(limited.calls).toHaveLength(1);
    expect(candidates()).toHaveLength(0);
    expect(first).toMatchObject({ status: 'deferred', judged: 0 });
    expect(logicalRows()).toEqual([
      expect.objectContaining({ feature: 'supersede_judge', final_path: 'deferred', final_reason: 'rate_limited' }),
    ]);

    const healthy = fakeChatPort(() => judgeReply('compatible'));
    const second = await service(healthy).scan({ runId: 'run-2' });

    expect(healthy.calls).toHaveLength(3);
    expect(second).toMatchObject({ status: 'completed', judged: 3 });
    expect(candidates()).toHaveLength(3);
  });

  it('parse_failed 와 llm_failed 는 그 쌍만 건너뛰고 429 defer 와 다른 failed 로 기록한다', async () => {
    seedThreePairs();
    const port = fakeChatPort((_request, index) =>
      index === 0 ? '판정 불가' : index === 1 ? new Error('500 server error') : judgeReply('pending'),
    );

    const result = await service(port).scan({ runId: 'run-1' });

    expect(port.calls).toHaveLength(3);
    expect(result).toMatchObject({ status: 'completed', judged: 1, failed: 2 });
    expect(candidates()).toHaveLength(1);
    expect(logicalRows().map((r) => [r.final_path, r.final_reason])).toEqual([
      ['failed', 'parse_failed'],
      ['failed', 'llm_failed'],
      ['llm', null],
    ]);
  });

  it('maxPairs 는 run 하나의 판정 시도 수이고 중복 건너뜀은 세지 않는다', async () => {
    seedThreePairs();
    const port = fakeChatPort(() => judgeReply('compatible'));
    const svc = service(port);

    const first = await svc.scan({ runId: 'run-1', maxPairs: 2 });
    const second = await svc.scan({ runId: 'run-2', maxPairs: 2 });

    expect(first).toMatchObject({ judged: 2, pairsConsidered: 3 });
    expect(second).toMatchObject({ judged: 1, skippedDuplicate: 2 });
    expect(port.calls).toHaveLength(3);
  });

  it('판정 중 기억 행이 영구 삭제되면 그 쌍은 건너뛰고, 소프트 삭제는 그대로 판정한다 (#1789)', async () => {
    const seed = () => {
      insertSeedMemory(db, { id: 'oldA', content: 'oldA 본문', createdAt: OLD_AT });
      insertSeedMemory(db, { id: 'oldB', content: 'oldB 본문', createdAt: OLD_AT });
      insertSeedMemory(db, { id: 'newN', content: 'newN 본문', createdAt: NEW_AT, vec: [0.9, 0.1, 0] });
    };
    const scanRemovingOldBAfterFirstJudge = async (remove: () => void) => {
      const port = fakeChatPort((_request, index) => {
        if (index === 0) {
          remove();
        }
        return judgeReply('compatible');
      });
      const summary = await service(port).scan({ runId: 'run-del' });
      return { summary, calls: port.calls.length };
    };

    seed();
    const hard = await scanRemovingOldBAfterFirstJudge(() => {
      db.prepare('DELETE FROM memory_item WHERE id = ?').run('oldB');
    });
    expect(hard.summary).toMatchObject({ judged: 1, pairsConsidered: 2, failed: 0 });
    expect(hard.calls).toBe(1);

    db.prepare('DELETE FROM memory_supersede_candidate').run();
    db.prepare('DELETE FROM memory_item').run();
    seed();
    const soft = await scanRemovingOldBAfterFirstJudge(() => {
      db.prepare('UPDATE memory_item SET is_deleted = 1 WHERE id = ?').run('oldB');
    });
    expect(soft.summary).toMatchObject({ judged: 2, pairsConsidered: 2 });
    expect(soft.calls).toBe(2);
  });

  it('LLM 이 설정되지 않으면 호출 없이 not_configured 로 끝나고 logical 행 하나를 남긴다', async () => {
    seedPair();

    const result = await service(null).scan({ runId: 'run-1' });

    expect(result).toMatchObject({ status: 'not_configured', judged: 0 });
    expect(candidates()).toHaveLength(0);
    expect(logicalRows()).toEqual([
      expect.objectContaining({ feature: 'supersede_judge', final_path: 'not_configured' }),
    ]);
  });

  /** 전체를 올려 전수 비교하는 옛 방식. 나눠 읽는 방식과 같은 쌍을 같은 순서로 내는지 대조하는 기준이다 (#1789). */
  function referencePairs(lookbackDays: number): Array<[string, string]> {
    const rows = db
      .prepare(
        `SELECT mi.id, mi.type, mi.owner_id AS ownerId, mi.project_id AS projectId, mi.privacy_scope AS scope,
                julianday(mi.created_at) AS jd, julianday(mi.created_at) >= julianday('now') - ? AS recent,
                mi.origin_source AS origin, me.embedding AS embedding, me.model AS model
         FROM memory_item mi JOIN memory_embedding me ON me.memory_id = mi.id AND me.projection_type = 'native'`,
      )
      .all(lookbackDays) as Array<Record<string, any>>;
    const key = (r: Record<string, any>) => JSON.stringify([r.ownerId, r.projectId, r.scope, r.type, r.model]);
    const origin = (r: Record<string, any>) => {
      const o = JSON.parse(r.origin) as { tool?: string; caller?: string };
      return o.tool === 'sleep-consolidation' ? 'consolidation' : o.caller === 'user' ? 'user' : 'unknown';
    };
    const pairs: Array<[string, string]> = [];
    for (const next of rows.filter((r) => r.recent === 1).sort((a, b) => b.jd - a.jd)) {
      rows
        .filter((o) => key(o) === key(next) && o.jd < next.jd && !(origin(next) === 'consolidation' && origin(o) === 'user'))
        .map((o) => ({ o, sim: cosineSimilarity(embeddingColumnToNumbers(next.embedding)!, embeddingColumnToNumbers(o.embedding)!) }))
        .filter(({ sim }) => sim >= 0.65)
        .sort((a, b) => b.sim - a.sim)
        .slice(0, 3)
        .forEach(({ o }) => pairs.push([o.id, next.id]));
    }
    return pairs;
  }

  it('나눠 읽어도 전체를 올려 전수 비교한 것과 같은 쌍을 같은 순서로 판정한다 (#1789)', async () => {
    let seed = 1789;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };
    const centers = [[1, 0, 0, 0], [0.8, 0.6, 0, 0], [0, 0, 1, 0]];
    for (let i = 0; i < 80; i += 1) {
      const c = centers[i % centers.length]!;
      const vec = i % 7 === 0 ? c : c.map((x) => x + (rand() - 0.5) * 0.4);
      insertSeedMemory(db, {
        id: `m${String(i).padStart(2, '0')}`,
        // 어휘가 겹치면 같은 대상 후보(#1939)로 앞서 판정되어 상위 3개 기준의 순서 대조가 깨진다
        content: String.fromCharCode(...Array.from({ length: 6 }, (_, k) => 0xac00 + i * 7 + k)),
        createdAt: isoDaysAgo(i < 20 ? 0.5 + rand() * 5 : 8 + rand() * 40),
        type: i % 5 === 0 ? 'episodic' : 'semantic',
        ownerId: i % 4 === 0 ? 'owner-b' : 'owner-a',
        vec: i % 11 === 0 ? null : vec,
        originSource: i % 3 === 0 ? { tool: 'sleep-consolidation' } : i % 3 === 1 ? { caller: 'user' } : {},
      });
    }
    const expected = referencePairs(7);
    expect(expected.length).toBeGreaterThan(10);

    const summary = await service(fakeChatPort(() => judgeReply('compatible'))).scan({ runId: 'run-eq', maxPairs: 1000 });

    expect(summary.pairsConsidered).toBe(expected.length);
    const judged = db
      .prepare('SELECT old_memory_id, new_memory_id FROM memory_supersede_candidate ORDER BY rowid')
      .all() as Array<{ old_memory_id: string; new_memory_id: string }>;
    expect(judged.map((r) => [r.old_memory_id, r.new_memory_id])).toEqual(expected);
    expect(summary.skippedNoEmbedding).toBe(8);
  });
});

describe('같은 대상 후보 우선 판정 (#1939)', () => {
  let db: Database.Database;

  beforeEach(async () => {
    db = await createSupersedeTestDb();
  });

  afterEach(() => closeSupersedeTestDb(db));

  const NEXT_TEXT = '배포 서버 주소는 10.0.0.5 이고 포트는 8080 이다. 접속 전에 방화벽을 확인한다.';
  /** 숫자만 바뀐 같은 문장. 병합 판정이 거절하고 어휘 겹침이 하한을 넘는다. */
  const SAME_TARGET_OLD = '배포 서버 주소는 10.0.0.4 이고 포트는 8080 이다. 접속 전에 방화벽을 확인한다.';
  const unit = (cosine: number) => [cosine, Math.sqrt(1 - cosine * cosine), 0];
  const service = (port: FakeChatPort) => new SupersedeCandidateService({ db, port, model: 'test-model' });
  const judgedOldIds = () =>
    (db.prepare('SELECT old_memory_id FROM memory_supersede_candidate ORDER BY rowid').all() as Array<{ old_memory_id: string }>).map(
      (row) => row.old_memory_id,
    );

  /** 상위 3개(o1~o3, 어휘 겹침 없음) 뒤 4위에 target 을 둔다. */
  function seed(target: { content: string; cosine: number }) {
    insertSeedMemory(db, { id: 'next', content: NEXT_TEXT, createdAt: NEW_AT });
    ['가나다라마바사', '아자차카타파하', '쌍기역니은디귿'].forEach((content, i) => {
      insertSeedMemory(db, { id: `o${i + 1}`, content, createdAt: OLD_AT, vec: unit(0.99 - i * 0.01) });
    });
    insertSeedMemory(db, { id: 'target', content: target.content, createdAt: OLD_AT, vec: unit(target.cosine) });
  }

  it('상위 3개 밖의 같은 대상 후보도 우선 쌍으로 만들어 maxPairs 1 에서 먼저 판정한다', async () => {
    seed({ content: SAME_TARGET_OLD, cosine: 0.95 });
    const port = fakeChatPort(() => judgeReply('confirmed', '주소가 바뀌었다'));

    const summary = await service(port).scan({ runId: 'run-1', maxPairs: 1 });

    expect(judgedOldIds()).toEqual(['target']);
    expect(summary).toMatchObject({ pairsConsidered: 4, priorityPairs: 1, priorityJudged: 1, judged: 1 });
  });

  it('병합 판정이 받는 쌍(옛 글이 새 글에 다 들어 있음)은 우선 쌍이 아니다', async () => {
    seed({ content: '배포 서버 주소는 10.0.0.5 이고 포트는 8080 이다.', cosine: 0.95 });
    const port = fakeChatPort(() => judgeReply('compatible'));

    const summary = await service(port).scan({ runId: 'run-1', maxPairs: 1 });

    expect(judgedOldIds()).toEqual(['o1']);
    expect(summary).toMatchObject({ pairsConsidered: 3, priorityPairs: 0, priorityJudged: 0 });
  });

  it('어휘 겹침이 하한 아래면 우선 쌍이 아니다', async () => {
    seed({ content: '서버 점검은 매주 화요일 밤에 한다고 공지했다', cosine: 0.95 });

    const summary = await service(fakeChatPort(() => judgeReply('compatible'))).scan({ runId: 'run-1', maxPairs: 1 });

    expect(summary).toMatchObject({ pairsConsidered: 3, priorityPairs: 0 });
  });

  it('cosine 이 rememberDedupThreshold 아래면 우선 쌍이 아니다', async () => {
    seed({ content: SAME_TARGET_OLD, cosine: 0.75 });

    const summary = await service(fakeChatPort(() => judgeReply('compatible'))).scan({ runId: 'run-1', maxPairs: 1 });

    expect(summary).toMatchObject({ pairsConsidered: 3, priorityPairs: 0 });
  });

  it('이미 판정한 우선 쌍은 다시 판정하지 않고 다음 쌍으로 넘어간다', async () => {
    seed({ content: SAME_TARGET_OLD, cosine: 0.95 });
    const port = fakeChatPort(() => judgeReply('compatible'));

    await service(port).scan({ runId: 'run-1', maxPairs: 1 });
    const second = await service(port).scan({ runId: 'run-2', maxPairs: 1 });

    expect(judgedOldIds()).toEqual(['target', 'o1']);
    expect(second).toMatchObject({ judged: 1, skippedDuplicate: 1, priorityPairs: 1, priorityJudged: 0 });
  });

  /** 상위 3개(o1~o3) 뒤에 숫자만 바뀐 같은 대상 후보 p1~p3 를 둔다. */
  function seedThreeSameTarget() {
    seed({ content: '서버 점검은 매주 화요일 밤에 한다고 공지했다', cosine: 0.5 });
    ['10.0.0.1', '10.0.0.2', '10.0.0.3'].forEach((ip, i) => {
      insertSeedMemory(db, { id: `p${i + 1}`, content: SAME_TARGET_OLD.replace('10.0.0.4', ip), createdAt: OLD_AT, vec: unit(0.95 - i * 0.01) });
    });
  }
  const failureRows = () => (db.prepare('SELECT COUNT(*) AS n FROM memory_supersede_judge_failure').get() as { n: number }).n;
  /** p1~p3(주소 10.0.0.1~3)와 짝지은 판정만 읽을 수 없는 응답을 받는다. */
  const garbageForSameTarget = (request: unknown) =>
    /10\.0\.0\.[123]\b/.test(JSON.stringify(request)) ? '읽을 수 없는 응답' : judgeReply('compatible');

  it('처음 보는 쌍 셋이 연달아 응답을 못 읽으면 차단기가 멈춘다(형식이 깨진 응답만 오는 장애)', async () => {
    seedThreeSameTarget();
    const summary = await service(fakeChatPort((request) => garbageForSameTarget(request))).scan({ runId: 'run-1', maxPairs: 8 });

    expect(summary).toMatchObject({ status: 'deferred', failed: 3, judged: 0 });
    expect(failureRows()).toBe(3);
  });

  it('전에 못 읽힌 쌍이 또 못 읽히면 낱개 실패로 보고 뒤 쌍을 판정하며, 두 번 실패한 입력은 다음에 건너뛴다', async () => {
    seedThreeSameTarget();
    const port = fakeChatPort((request) => garbageForSameTarget(request));

    await service(port).scan({ runId: 'run-1', maxPairs: 8 });
    const second = await service(port).scan({ runId: 'run-2', maxPairs: 8 });
    const third = await service(port).scan({ runId: 'run-3', maxPairs: 8 });

    expect(second).toMatchObject({ status: 'completed', failed: 3, judged: 3 });
    expect(third).toMatchObject({ status: 'completed', skippedFailed: 3, judged: 0 });
  });

  const failureCounts = () =>
    db.prepare('SELECT old_memory_id AS id, failure_count AS n FROM memory_supersede_judge_failure ORDER BY old_memory_id').all();

  it('차단기가 걸린 run 에서는 되풀이 실패 횟수를 올리지 않아, 장애 동안 실패한 쌍이 건너뛰기로 굳지 않는다', async () => {
    seedThreeSameTarget();
    await service(fakeChatPort((request) => garbageForSameTarget(request))).scan({ runId: 'run-1', maxPairs: 8 });

    const outage = await service(fakeChatPort(() => '읽을 수 없는 응답')).scan({ runId: 'run-2', maxPairs: 8 });

    expect(outage).toMatchObject({ status: 'deferred', failed: 6 });
    expect(failureCounts()).toEqual([
      { id: 'o1', n: 1 }, { id: 'o2', n: 1 }, { id: 'o3', n: 1 },
      { id: 'p1', n: 1 }, { id: 'p2', n: 1 }, { id: 'p3', n: 1 },
    ]);
    const recovered = await service(fakeChatPort(() => judgeReply('compatible'))).scan({ runId: 'run-3', maxPairs: 8 });
    expect(recovered).toMatchObject({ skippedFailed: 0, judged: 6 });
  });

  it('두 번 못 읽힌 입력도 모델을 바꾸면 다시 판정한다', async () => {
    seedThreeSameTarget();
    const garbage = fakeChatPort((request) => garbageForSameTarget(request));
    await service(garbage).scan({ runId: 'run-1', maxPairs: 8 });
    await service(garbage).scan({ runId: 'run-2', maxPairs: 8 });

    const switched = await new SupersedeCandidateService({ db, port: fakeChatPort(() => judgeReply('compatible')), model: 'model-b' }).scan({
      runId: 'run-3',
      maxPairs: 8,
    });

    expect(switched).toMatchObject({ skippedFailed: 0, priorityJudged: 3 });
  });

  it('재판정 표시가 있는 쌍도 두 번 못 읽히면 건너뛴다', async () => {
    insertSeedMemory(db, { id: 'lo', content: '회의실은 3층이다.', createdAt: isoDaysAgo(40) });
    insertSeedMemory(db, { id: 'ln', content: '회의실을 4층으로 옮겼다.', createdAt: isoDaysAgo(30) });
    db.prepare(
      `INSERT INTO memory_supersede_candidate (
         id, old_memory_id, new_memory_id, owner_id, project_id, privacy_scope, memory_type, verdict, rationale,
         evidence_quote, old_content_sha256, new_content_sha256, provider, model, prompt_version, input_hash,
         llm_logical_request_id, created_at, rejudge_requested_at
       ) VALUES ('legacy', 'lo', 'ln', NULL, NULL, 'private', 'semantic', 'pending', 'r', NULL, ?, ?, 'gemini', 'm', 'v2', 'h', NULL, ?, ?)`,
    ).run(sha256('회의실은 3층이다.'), sha256('회의실을 4층으로 옮겼다.'), isoDaysAgo(20), isoDaysAgo(1));
    const port = fakeChatPort(() => '읽을 수 없는 응답');

    await service(port).scan({ runId: 'run-1' });
    await service(port).scan({ runId: 'run-2' });
    const third = await service(port).scan({ runId: 'run-3' });

    expect(port.calls).toHaveLength(2);
    expect(third).toMatchObject({ skippedFailed: 1, rejudged: 0 });
  });

  it('제공자 실패(llm_failed)는 쌍 탓이 아니라 실패 기록에 남기지 않는다', async () => {
    seedThreeSameTarget();
    const summary = await service(fakeChatPort(() => new Error('upstream 500'))).scan({ runId: 'run-1', maxPairs: 8 });

    expect(summary).toMatchObject({ status: 'deferred', failed: 3 });
    expect(failureRows()).toBe(0);
  });

  it('정지로 모델 호출이 끊겨 결과가 버려진 쌍은 후보도 실패 기록도 남기지 않고 다음 scan 이 다시 판정한다 (#1941)', async () => {
    seedThreeSameTarget();
    const aborted = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
    const cut = await service(fakeChatPort(() => aborted)).scan({ runId: 'run-1', maxPairs: 8 });

    expect(cut).toMatchObject({ status: 'deferred', judged: 0, failed: 3 });
    expect(judgedOldIds()).toEqual([]);
    expect(failureRows()).toBe(0);

    const next = await service(fakeChatPort(() => judgeReply('compatible'))).scan({ runId: 'run-2', maxPairs: 8 });

    expect(next).toMatchObject({ pairsConsidered: 6, judged: 6, skippedDuplicate: 0, skippedFailed: 0 });
    expect(judgedOldIds()).toHaveLength(6);
  });

  it('우선 쌍은 한 번 실행 상한의 절반까지만 판정하고 나머지 몫을 일반 쌍에 남긴다', async () => {
    seedThreeSameTarget();
    const summary = await service(fakeChatPort(() => judgeReply('compatible'))).scan({ runId: 'run-1', maxPairs: 4 });

    expect(summary).toMatchObject({ priorityPairs: 3, priorityJudged: 2, priorityCapped: 1, judged: 4 });
    expect(judgedOldIds()).toEqual(['p1', 'p2', 'o1', 'o2']);
  });

  it('우선 쌍이 상위 3개 안에 있어도 앞선 쌍보다 먼저 판정한다', async () => {
    seed({ content: SAME_TARGET_OLD, cosine: 0.95 });
    db.prepare(`UPDATE memory_item SET content = ? WHERE id = 'o2'`).run(SAME_TARGET_OLD);
    db.prepare(`UPDATE memory_item SET content = ? WHERE id = 'target'`).run('가나다라 완전히 다른 글');

    const summary = await service(fakeChatPort(() => judgeReply('compatible'))).scan({ runId: 'run-1', maxPairs: 1 });

    expect(judgedOldIds()).toEqual(['o2']);
    expect(summary).toMatchObject({ pairsConsidered: 3, priorityPairs: 1, priorityJudged: 1 });
  });
});

describe('resolveSupersedeMaxPairs (#1840)', () => {
  const saved = process.env.SUPERSEDE_CANDIDATE_SCAN_MAX_PAIRS;
  afterEach(() => {
    if (saved === undefined) delete process.env.SUPERSEDE_CANDIDATE_SCAN_MAX_PAIRS;
    else process.env.SUPERSEDE_CANDIDATE_SCAN_MAX_PAIRS = saved;
  });

  it('비었거나 1~200 밖이면 20, 안이면 그 값', () => {
    const read = (value: string | undefined) => {
      if (value === undefined) delete process.env.SUPERSEDE_CANDIDATE_SCAN_MAX_PAIRS;
      else process.env.SUPERSEDE_CANDIDATE_SCAN_MAX_PAIRS = value;
      return resolveSupersedeMaxPairs();
    };
    expect([undefined, '', '0', '201', 'x', '7', '200'].map(read)).toEqual([20, 20, 20, 20, 20, 7, 200]);
  });
});
