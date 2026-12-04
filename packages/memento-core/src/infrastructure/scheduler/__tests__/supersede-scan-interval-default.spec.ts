import { afterEach, describe, expect, it } from 'vitest';
import { mergeBatchSchedulerJobConfig } from '../batch-scheduler/batch-scheduler-default-config.js';

describe('대체 후보 스캔 주기 기본값 (#1957)', () => {
  const saved = {
    budget: process.env.SUPERSEDE_DAILY_BUDGET_USD,
    interval: process.env.SUPERSEDE_CANDIDATE_SCAN_INTERVAL_MS,
  };
  afterEach(() => {
    for (const [key, value] of [
      ['SUPERSEDE_DAILY_BUDGET_USD', saved.budget],
      ['SUPERSEDE_CANDIDATE_SCAN_INTERVAL_MS', saved.interval],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('상한을 설정하지 않으면 하루 한 번이다', () => {
    delete process.env.SUPERSEDE_DAILY_BUDGET_USD;
    delete process.env.SUPERSEDE_CANDIDATE_SCAN_INTERVAL_MS;
    const config = mergeBatchSchedulerJobConfig();
    expect(config.supersedeCandidateScanInterval).toBe(86_400_000);
    expect(config.supersedeDailyBudgetUsd).toBeNull();
  });

  it('상한을 설정하면 한 시간마다, 주기를 직접 주면 그 값이다', () => {
    process.env.SUPERSEDE_DAILY_BUDGET_USD = '0.5';
    delete process.env.SUPERSEDE_CANDIDATE_SCAN_INTERVAL_MS;
    const config = mergeBatchSchedulerJobConfig();
    expect(config.supersedeCandidateScanInterval).toBe(3_600_000);
    expect(config.supersedeDailyBudgetUsd).toBe(0.5);
    process.env.SUPERSEDE_CANDIDATE_SCAN_INTERVAL_MS = '7200000';
    expect(mergeBatchSchedulerJobConfig().supersedeCandidateScanInterval).toBe(7_200_000);
  });
});
