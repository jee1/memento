import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { planSupersedeScanBudget, type SupersedeScanBudgetInput } from '../supersede-scan-budget.js';
import { closeSupersedeTestDb, createSupersedeTestDb, insertSeedMemory } from './supersede-test-support.js';

const NOW = new Date('2026-12-05T12:00:00.000Z');
const input = (override: Partial<SupersedeScanBudgetInput> = {}): SupersedeScanBudgetInput => ({
  model: 'claude-haiku-5-5',
  budgetUsd: 0.25,
  dailyPairs: 20,
  pairsPerRun: 45,
  now: NOW,
  ...override,
});

describe('planSupersedeScanBudget (#1957)', () => {
  let db: Database.Database;

  beforeEach(async () => {
    db = await createSupersedeTestDb();
  });

  afterEach(() => closeSupersedeTestDb(db));

  /** 쌍당 입력 2,000, 출력 400 토큰이면 Haiku 5.5 로 0.0004달러. */
  const attempt = (hoursAgo: number, over: { model?: string; tokens?: [number, number] | null; outcome?: string } = {}) => {
    const tokens = over.tokens === undefined ? [2000, 400] : over.tokens;
    const at = new Date(NOW.getTime() - hoursAgo * 3_600_000).toISOString();
    db.prepare(
      `INSERT INTO llm_usage_attempt (id, logical_request_id, attempt_index, feature, provider, model, outcome, attempt_coverage,
         input_tokens, output_tokens, usage_unknown, pacific_date, created_at)
       VALUES (?, ?, 0, 'supersede_judge', 'anthropic', ?, ?, 'full', ?, ?, ?, ?, ?)`,
    ).run(randomUUID(), randomUUID(), over.model ?? 'claude-haiku-5-5', over.outcome ?? 'success', tokens?.[0] ?? null, tokens?.[1] ?? null, tokens ? 0 : 1, at.slice(0, 10), at);
  };
  const attempts = (count: number, hoursAgo = 1, over: Parameters<typeof attempt>[1] = {}) => {
    for (let i = 0; i < count; i += 1) attempt(hoursAgo, over);
  };

  it('기록이 없으면 한 실행의 쌍 수까지 판정한다', () => {
    expect(planSupersedeScanBudget(db, input())).toMatchObject({ mode: 'usd', maxPairs: 45, spentUsd: 0 });
  });

  it('지출이 상한에 닿으면 0 을 내고, 24시간이 지나면 다시 판정한다', () => {
    attempts(650, 2);

    expect(planSupersedeScanBudget(db, input())).toMatchObject({ mode: 'usd', maxPairs: 0 });
    expect(planSupersedeScanBudget(db, input({ now: new Date(NOW.getTime() + 21 * 3_600_000) })).maxPairs).toBe(0);
    expect(planSupersedeScanBudget(db, input({ now: new Date(NOW.getTime() + 23 * 3_600_000) })).maxPairs).toBe(45);
  });

  it('남은 금액이 한 실행보다 적으면 남은 쌍 수만 낸다', () => {
    attempts(589, 3);

    const plan = planSupersedeScanBudget(db, input());

    expect(plan.spentUsd).toBeCloseTo(0.2356, 4);
    expect(plan.maxPairs).toBe(36);
  });

  it('토큰을 모르는 시도는 0달러가 아니라 쌍당 평균으로 센다', () => {
    attempts(10, 1);
    attempts(590, 1, { tokens: null });

    const plan = planSupersedeScanBudget(db, input());

    expect(plan.spentUsd).toBeCloseTo(0.24, 4);
    expect(plan.maxPairs).toBe(25);
  });

  it('사용량 기록이 없어도 판정 기록 수로 지출을 센다', () => {
    insertSeedMemory(db, { id: 'old', content: 'o', createdAt: '2026-11-01T00:00:00.000Z' });
    insertSeedMemory(db, { id: 'new', content: 'n', createdAt: '2026-12-05T00:00:00.000Z' });
    const insert = db.prepare(
      `INSERT INTO memory_supersede_candidate (id, old_memory_id, new_memory_id, privacy_scope, memory_type, verdict, rationale,
         old_content_sha256, new_content_sha256, provider, model, prompt_version, input_hash, created_at)
       VALUES (?, 'old', 'new', 'private', 'semantic', 'compatible', 'r', 'a', 'b', 'anthropic', 'claude-haiku-5-5', 'v', ?, ?)`,
    );
    for (let i = 0; i < 500; i += 1) insert.run(randomUUID(), randomUUID(), new Date(NOW.getTime() - 3_600_000).toISOString());

    expect(planSupersedeScanBudget(db, input()).maxPairs).toBe(0);
  });

  it('상한이 0 이면 판정하지 않는다', () => {
    expect(planSupersedeScanBudget(db, input({ budgetUsd: 0 })).maxPairs).toBe(0);
  });

  it('단가를 모르는 모델은 24시간 쌍 수 상한으로 센다', () => {
    attempts(15, 5, { model: 'gemini-3-flash-preview' });

    expect(planSupersedeScanBudget(db, input({ model: 'gemini-3-flash-preview' }))).toMatchObject({ mode: 'pairs', maxPairs: 5, attemptsLast24h: 15 });
    attempts(5, 5, { model: 'gemini-3-flash-preview' });
    expect(planSupersedeScanBudget(db, input({ model: 'gemini-3-flash-preview' })).maxPairs).toBe(0);
  });
  it('429 시도는 과금되지 않아 달러로 세지 않는다', () => {
    attempts(650, 2, { tokens: null, outcome: 'rate_limited' });

    expect(planSupersedeScanBudget(db, input())).toMatchObject({ mode: 'usd', maxPairs: 45, spentUsd: 0 });
  });

  it('제공자를 바꾼 날 옛 모델의 사용량과 판정 기록은 새 모델의 상한을 먹지 않는다', () => {
    attempts(400, 2, { model: 'gemini-3-flash-preview' });
    insertSeedMemory(db, { id: 'old', content: 'o', createdAt: '2026-11-01T00:00:00.000Z' });
    insertSeedMemory(db, { id: 'new', content: 'n', createdAt: '2026-12-05T00:00:00.000Z' });
    const insert = db.prepare(
      `INSERT INTO memory_supersede_candidate (id, old_memory_id, new_memory_id, privacy_scope, memory_type, verdict, rationale,
         old_content_sha256, new_content_sha256, provider, model, prompt_version, input_hash, created_at)
       VALUES (?, 'old', 'new', 'private', 'semantic', 'compatible', 'r', 'a', 'b', 'gemini', 'gemini-3-flash-preview', 'v', ?, ?)`,
    );
    for (let i = 0; i < 400; i += 1) insert.run(randomUUID(), randomUUID(), new Date(NOW.getTime() - 3_600_000).toISOString());

    expect(planSupersedeScanBudget(db, input())).toMatchObject({ mode: 'usd', maxPairs: 45, spentUsd: 0 });
    expect(planSupersedeScanBudget(db, input({ model: 'gemini-3-flash-preview', dailyPairs: 20 })).maxPairs).toBe(0);
  });

  it('날짜가 붙은 모델 id 도 같은 단가로 달러로 센다', () => {
    attempts(100, 1, { model: 'claude-haiku-5-5-20261001' });

    const plan = planSupersedeScanBudget(db, input({ model: 'claude-haiku-5-5-20261001' }));

    expect(plan.mode).toBe('usd');
    expect(plan.spentUsd).toBeCloseTo(0.04, 4);
  });
});
