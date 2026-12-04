import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  closeSupersedeTestDb,
  createSupersedeTestDb,
  fakeChatPort,
  insertSeedMemory,
  isoDaysAgo,
  judgeReply,
} from '../../../../domains/memory/supersede/__tests__/supersede-test-support.js';
import { jobRunSummaryFieldsFromBatchJobResult } from '../../batch-scheduler/batch-job-result-job-run-summary.js';
import type { BatchSchedulerRunContext } from '../batch-scheduler-run-context.js';
import { runSupersedeCandidateScan } from '../batch-scheduler-supersede-handlers.js';

const { resolveSupersedeLlm } = vi.hoisted(() => ({ resolveSupersedeLlm: vi.fn() }));
vi.mock('../../../../domains/memory/supersede/supersede-llm-resolver.js', () => ({ resolveSupersedeLlm }));

/** budget 은 기동 때 읽은 하루 비용 상한이다. 시험이 process.env 를 바꿔도 스케줄러는 이 값만 쓴다. */
function context(db: Database.Database, enabled: boolean, budget: number | null = null): BatchSchedulerRunContext {
  return {
    db,
    config: { supersedeCandidateScanEnabled: enabled, supersedeDailyBudgetUsd: budget },
    log: vi.fn(),
  } as unknown as BatchSchedulerRunContext;
}

describe('runSupersedeCandidateScan (#1548)', () => {
  let db: Database.Database;

  beforeEach(async () => {
    db = await createSupersedeTestDb();
    resolveSupersedeLlm.mockReset();
    insertSeedMemory(db, { id: 'old', content: '회의실은 3층이다.', createdAt: isoDaysAgo(10) });
    insertSeedMemory(db, { id: 'new', content: '회의실을 4층으로 옮겼다.', createdAt: isoDaysAgo(1), vec: [0.9, 0.1, 0] });
  });

  afterEach(() => closeSupersedeTestDb(db));

  it('flag 가 꺼져 있으면 LLM 설정도 호출도 없이 skipped 성공으로 끝난다', async () => {
    const result = await runSupersedeCandidateScan(context(db, false));

    expect(resolveSupersedeLlm).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      jobType: 'supersede_candidate_scan',
      success: true,
      processed: 0,
      warnings: ['disabled'],
      details: { status: 'skipped' },
    });
    expect(db.prepare('SELECT COUNT(*) AS n FROM llm_usage_logical').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM memory_supersede_candidate').get()).toEqual({ n: 0 });
  });

  it('flag 가 켜져 있으면 판정 건수를 processed 와 job_run 요약에 남긴다', async () => {
    // 인용 없는 확정은 판정기가 pending 으로 내린다 (#1943).
    const port = fakeChatPort(() => judgeReply('confirmed'));
    resolveSupersedeLlm.mockResolvedValue({ port, model: 'test-model' });

    const result = await runSupersedeCandidateScan(context(db, true));

    expect(port.calls).toHaveLength(1);
    expect(result).toMatchObject({ success: true, processed: 1, errors: [] });
    const summary = jobRunSummaryFieldsFromBatchJobResult(result);
    expect(JSON.parse(summary.details_json!)).toMatchObject({
      status: 'completed',
      pairsConsidered: 1,
      judged: 1,
      byVerdict: { confirmed: 0, partial: 0, pending: 1, compatible: 0 },
    });
  });

  it('LLM 이 설정되지 않으면 not_configured 경고로 성공 처리하고 호출하지 않는다', async () => {
    resolveSupersedeLlm.mockResolvedValue(null);

    const result = await runSupersedeCandidateScan(context(db, true));

    expect(result).toMatchObject({ success: true, processed: 0, details: { status: 'not_configured' } });
    expect(result.warnings).toEqual(['not_configured']);
  });

  it('429 로 미뤄지면 deferred 경고를 남기되 job 은 실패시키지 않는다', async () => {
    resolveSupersedeLlm.mockResolvedValue({
      port: fakeChatPort(() => new Error('429 rate limit exceeded')),
      model: 'test-model',
    });

    const result = await runSupersedeCandidateScan(context(db, true));

    expect(result).toMatchObject({ success: true, processed: 0, details: { status: 'deferred' } });
    expect(result.warnings).toEqual(['deferred']);
  });

  describe('하루 비용 상한 SUPERSEDE_DAILY_BUDGET_USD (#1957)', () => {
    const saved = process.env.SUPERSEDE_DAILY_BUDGET_USD;
    afterEach(() => {
      if (saved === undefined) delete process.env.SUPERSEDE_DAILY_BUDGET_USD;
      else process.env.SUPERSEDE_DAILY_BUDGET_USD = saved;
    });

    const spend = (count: number) => {
      const at = new Date(Date.now() - 3_600_000).toISOString();
      const insert = db.prepare(
        `INSERT INTO llm_usage_attempt (id, logical_request_id, attempt_index, feature, provider, model, outcome, attempt_coverage,
           input_tokens, output_tokens, usage_unknown, pacific_date, created_at)
         VALUES (?, ?, 0, 'supersede_judge', 'anthropic', 'claude-haiku-5-5', 'success', 'full', 2000, 400, 0, ?, ?)`,
      );
      for (let i = 0; i < count; i += 1) insert.run(randomUUID(), randomUUID(), at.slice(0, 10), at);
    };
    /**
     * 새 기억 n개가 'old', 'new' 와 각각 짝이 되어 쌍 2n개를 만든다. 생성 시각을 하나로 고정해 서로는 짝이 되지 않고(시계에 따라 쌍 수가 달라지지 않는다),
     * 글을 서로 다르게 써서 같은 대상 후보(우선 쌍, 실행 상한의 절반만 쓴다)로 분류되지 않는다.
     */
    const seedPairs = (n: number) => {
      const createdAt = isoDaysAgo(0.5);
      for (let i = 0; i < n; i += 1) {
        const topic = String.fromCharCode(0xac00 + i * 7) + String.fromCharCode(0xac00 + i * 13 + 100);
        insertSeedMemory(db, { id: `extra${i}`, content: `${topic} 같은 전혀 다른 이야기를 적은 글 ${i * 977}`, createdAt, vec: [0.9, 0.1, 0] });
      }
    };

    it('설정하지 않으면 지난 24시간 지출이 얼마든 옛 동작 그대로 한 번에 20쌍을 판정하고 계획을 만들지 않는다', async () => {
      delete process.env.SUPERSEDE_DAILY_BUDGET_USD;
      spend(5000);
      seedPairs(30);
      const port = fakeChatPort(() => judgeReply('compatible'));
      resolveSupersedeLlm.mockResolvedValue({ port, model: 'claude-haiku-5-5' });

      const result = await runSupersedeCandidateScan(context(db, true));

      expect(port.calls).toHaveLength(20);
      expect(result).toMatchObject({ success: true, processed: 20, details: { status: 'completed' } });
      expect(result.details).not.toHaveProperty('budget');
      expect(result.warnings).toEqual([]);
    });

    it('설정 탭이 실행 사이에 상한을 새로 넣어도 기동 때 비어 있었으면 옛 동작 그대로다', async () => {
      process.env.SUPERSEDE_DAILY_BUDGET_USD = '0.25';
      spend(5000);
      seedPairs(30);
      const port = fakeChatPort(() => judgeReply('compatible'));
      resolveSupersedeLlm.mockResolvedValue({ port, model: 'claude-haiku-5-5' });

      const result = await runSupersedeCandidateScan(context(db, true, null));

      expect(port.calls).toHaveLength(20);
      expect(result.details).not.toHaveProperty('budget');
    });

    it('설정 탭이 실행 사이에 상한을 비워도 기동 때 읽은 값을 따라 주기와 어긋나지 않는다', async () => {
      delete process.env.SUPERSEDE_DAILY_BUDGET_USD;
      spend(650);
      const port = fakeChatPort(() => judgeReply('compatible'));
      resolveSupersedeLlm.mockResolvedValue({ port, model: 'claude-haiku-5-5' });

      const result = await runSupersedeCandidateScan(context(db, true, 0.25));

      expect(port.calls).toHaveLength(0);
      expect(result).toMatchObject({ details: { reason: 'budget_exhausted', budget: { mode: 'usd', maxPairs: 0 } } });
    });

    it('상한 0 은 단가를 모르는 모델도 판정하지 않는다', async () => {
      seedPairs(5);
      const port = fakeChatPort(() => judgeReply('compatible'));
      resolveSupersedeLlm.mockResolvedValue({ port, model: 'test-model' });

      const result = await runSupersedeCandidateScan(context(db, true, 0));

      expect(port.calls).toHaveLength(0);
      expect(result.details).toMatchObject({ reason: 'budget_exhausted', budget: { mode: 'pairs', maxPairs: 0 } });
    });

    it('지난 24시간 지출이 상한에 닿았으면 쌍도 만들지 않고 skipped 로 끝난다', async () => {
      spend(650);
      const port = fakeChatPort(() => judgeReply('compatible'));
      resolveSupersedeLlm.mockResolvedValue({ port, model: 'claude-haiku-5-5' });

      const result = await runSupersedeCandidateScan(context(db, true, 0.25));

      expect(port.calls).toHaveLength(0);
      expect(result).toMatchObject({
        success: true,
        processed: 0,
        warnings: ['budget_exhausted'],
        details: { status: 'skipped', reason: 'budget_exhausted', budget: { mode: 'usd', maxPairs: 0 } },
      });
      expect(db.prepare('SELECT COUNT(*) AS n FROM memory_supersede_candidate').get()).toEqual({ n: 0 });
    });

    it('상한 안이면 한 실행에 45쌍까지 판정하고 계획을 job_run 요약에 남긴다', async () => {
      spend(10);
      seedPairs(60);
      const port = fakeChatPort(() => judgeReply('compatible'));
      resolveSupersedeLlm.mockResolvedValue({ port, model: 'claude-haiku-5-5' });

      const result = await runSupersedeCandidateScan(context(db, true, 0.25));

      expect(port.calls).toHaveLength(45);
      expect(result).toMatchObject({ processed: 45, details: { status: 'completed', budget: { mode: 'usd', maxPairs: 45 } } });
    });

    it('단가를 모르는 모델은 상한을 설정해도 24시간 20쌍이다', async () => {
      seedPairs(30);
      const port = fakeChatPort(() => judgeReply('compatible'));
      resolveSupersedeLlm.mockResolvedValue({ port, model: 'test-model' });

      const result = await runSupersedeCandidateScan(context(db, true, 0.25));

      expect(port.calls).toHaveLength(20);
      expect(result.details).toMatchObject({ budget: { mode: 'pairs', maxPairs: 20 } });
    });
  });
});
