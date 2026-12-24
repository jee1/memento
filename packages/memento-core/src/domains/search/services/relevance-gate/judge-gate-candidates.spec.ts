import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupTestDatabase } from '../../../../test/helpers/test-database.js';
import { mementoConfig } from '../../../../shared/config/index.js';
import { judgeGateCandidates, UNSENT_KEEP_MIN_RELEVANCE, UNSENT_KEEP_MIN_TEXT, UNSENT_KEEP_MIN_VECTOR } from './judge-gate-candidates.js';

/** 첨부 기억을 보내지 않을 때의 남기기 규칙 (#1937) */
describe('judgeGateCandidates', () => {
  let db: Database.Database;
  const onError = mementoConfig.searchRejectionGateOnError;

  beforeEach(async () => {
    db = await setupTestDatabase();
  });
  afterEach(() => {
    db.close();
    mementoConfig.searchRejectionGateOnError = onError;
    mementoConfig.attachmentTextEgress = false;
  });

  function candidate(id: string, opts: { attachment?: boolean; relevance?: number; text?: number; vector?: number } = {}) {
    db.prepare(`INSERT INTO memory_item (id, type, content, origin_source) VALUES (?, 'episodic', ?, ?)`)
      .run(id, `본문 ${id}`, JSON.stringify(opts.attachment ? { attachments: [{ kind: 'image' }] } : {}));
    const relevance = opts.relevance ?? 0.9;
    return { id, content: `본문 ${id}`, textScore: opts.text ?? relevance, vectorScore: opts.vector ?? relevance };
  }
  const gate = (...scores: number[]) => ({ score: vi.fn(async (_query: string, docs: string[]) => docs.map((_, i) => scores[i] ?? Number.NaN)) });
  const near = UNSENT_KEEP_MIN_RELEVANCE;

  it('보낸 후보가 기각되면 기준을 넘는 첨부만 남긴다', async () => {
    const g = gate(0.01);
    const items = [candidate('plain'), candidate('photo', { attachment: true, relevance: near }), candidate('far', { attachment: true, relevance: near - 0.01 })];

    const judged = await judgeGateCandidates(g, db, 'q', items);

    expect(g.score).toHaveBeenCalledWith('q', ['본문 plain']);
    expect(judged).toMatchObject({ outcome: 'passed', judgeVerdict: 'rejected', withheld: 2, verdict: { rejected: true, topScore: 0.01 } });
    expect([...judged.keptUnsentIds]).toEqual(['photo']);
    expect(judged.scores).toEqual([0.01, Number.NaN, Number.NaN]);
  });

  it('보낸 후보가 기각되고 첨부도 기준에 못 미치면 기각이다', async () => {
    const judged = await judgeGateCandidates(gate(0.01), db, 'q', [candidate('plain'), candidate('far', { attachment: true, relevance: 0.2 })]);
    expect(judged).toMatchObject({ outcome: 'rejected', verdict: { rejected: true } });
  });

  it.each([[0.9, 'passed'], [0.2, 'rejected']] as const)('첨부뿐이면 묻지 않고 로컬 점수(%s)로만 정한다', async (relevance, outcome) => {
    const g = gate();
    const judged = await judgeGateCandidates(g, db, 'q', [candidate('photo', { attachment: true, relevance })]);
    expect(g.score).not.toHaveBeenCalled();
    expect(judged).toMatchObject({ outcome, judgeVerdict: 'not_asked', withheld: 1, verdict: { topScore: null } });
  });

  it('앞자리를 첨부가 차지하면 아래 순위의 보통 기억으로 채워 묻고, 첨부는 앞자리 것만 남긴다', async () => {
    const items = [
      candidate('p1', { attachment: true }), candidate('p2', { attachment: true }), candidate('n1'), candidate('p3', { attachment: true }), candidate('n2'), candidate('n3'),
    ];
    const pass = await judgeGateCandidates(gate(0.9), db, 'q', items, 2);
    expect(pass).toMatchObject({ judgeVerdict: 'passed', withheld: 2 });
    expect(pass.candidates.map((item) => item.id)).toEqual(['p1', 'p2', 'n1', 'n2']);
    expect(pass.scores).toEqual([Number.NaN, Number.NaN, 0.9, Number.NaN]);
    const reject = await judgeGateCandidates(gate(0.01, 0.01), db, 'q', items, 2);
    expect([...reject.keptUnsentIds]).toEqual(['p1', 'p2']);
  });

  it.each([
    ['낱말이 안 겹쳐도 뜻이 가깝다', { text: 0, vector: UNSENT_KEEP_MIN_VECTOR }, true],
    ['뜻이 덜 가깝고 낱말도 안 겹친다', { text: 0, vector: UNSENT_KEEP_MIN_VECTOR - 0.01 }, false],
    ['임베딩이 없고 낱말이 맞는다', { text: UNSENT_KEEP_MIN_TEXT, vector: 0 }, true],
    ['임베딩이 없고 낱말이 덜 맞는다', { text: UNSENT_KEEP_MIN_TEXT - 0.01, vector: 0 }, false],
    ['낱말은 맞지만 잰 벡터가 멀다', { text: UNSENT_KEEP_MIN_TEXT, vector: 0.1 }, false],
  ])('한 레인만 맞은 첨부: %s', async (_name, scores, kept) => {
    const judged = await judgeGateCandidates(gate(0.01), db, 'q', [candidate('plain'), candidate('photo', { attachment: true, ...scores })]);
    expect(judged.keptUnsentIds.has('photo')).toBe(kept);
  });

  it('점수는 보낸 후보의 원래 자리에 놓인다', async () => {
    const items = [candidate('photo', { attachment: true }), candidate('a'), candidate('gone-photo', { attachment: true }), candidate('b')];
    const judged = await judgeGateCandidates(gate(0.7, 0.3), db, 'q', items);
    expect(judged.scores).toEqual([Number.NaN, 0.7, Number.NaN, 0.3]);
    expect(judged).toMatchObject({ outcome: 'passed', verdict: { rejected: false, unscored: 0 } });
  });

  it('DB 에 없는 기억은 첨부였는지 알 수 없어 보내지 않는다', async () => {
    const g = gate(0.9);
    const items = [candidate('plain'), candidate('deleted')];
    db.prepare(`DELETE FROM memory_item WHERE id = 'deleted'`).run();
    await judgeGateCandidates(g, db, 'q', items);
    expect(g.score).toHaveBeenCalledWith('q', ['본문 plain']);
  });

  it('게이트가 점수를 못 주면 전과 같이 on_error 를 따른다', async () => {
    const items = [candidate('plain'), candidate('photo', { attachment: true })];
    mementoConfig.searchRejectionGateOnError = 'pass';
    expect(await judgeGateCandidates(gate(), db, 'q', items)).toMatchObject({ outcome: 'fail_open', verdict: { rejected: false } });
  });

  const HEAD_QUERY = '[첨부 1: 그림, 원본은 받는 폴더에] 회의실';

  it.each([
    ['덩어리 머리', HEAD_QUERY],
    ['그림 설명 머리', '그림 설명(모델이 씀, 장소는 틀리기도 함): 회의실'],
    ['원본 지문', `원본 sha256: ${'a'.repeat(64)}`],
  ])('질의에 첨부 줄(%s)이 있으면 묻지 않고 앞자리를 로컬 점수로 정한다', async (_name, query) => {
    mementoConfig.searchRejectionGateOnError = 'open';
    const g = gate(0.9);
    const items = [candidate('near'), candidate('far', { relevance: 0.2 }), candidate('photo', { attachment: true }), candidate('below')];

    const judged = await judgeGateCandidates(g, db, query, items, 3);

    expect(g.score).not.toHaveBeenCalled();
    expect(judged).toMatchObject({ outcome: 'passed', judgeVerdict: 'not_asked', withheld: 3, verdict: { rejected: true, topScore: null } });
    expect(judged.candidates.map((item) => item.id)).toEqual(['near', 'far', 'photo']);
    expect([...judged.keptUnsentIds]).toEqual(['near', 'photo']);
  });

  it('질의에 첨부 줄이 있고 로컬 점수가 모두 모자라면 기각이다', async () => {
    const judged = await judgeGateCandidates(gate(0.9), db, HEAD_QUERY, [candidate('far', { relevance: 0.2 })]);
    expect(judged).toMatchObject({ outcome: 'rejected', judgeVerdict: 'not_asked' });
  });

  it.each([
    ['첨부를 말할 뿐인 질의', '첨부 1 그림 설명(모델) 원본 sha256 이 뭐지', false],
    ['보내기를 켠 설치의 첨부 줄 질의', HEAD_QUERY, true],
  ])('%s는 그대로 한 번 묻는다', async (_name, query, egress) => {
    mementoConfig.attachmentTextEgress = egress;
    const g = gate(0.9);
    const judged = await judgeGateCandidates(g, db, query, [candidate('plain')]);
    expect(g.score.mock.calls).toEqual([[query, ['본문 plain']]]);
    expect(judged).toMatchObject({ outcome: 'passed', judgeVerdict: 'passed', withheld: 0, scores: [0.9] });
  });
});
