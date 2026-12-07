import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { mementoConfig, resolveSupersedeMaxPairs } from '../../../shared/config/index.js';
import { SUPERSEDE_PAIRS_PER_RUN } from '../../../shared/config/constants.js';
import { autoApplyConfirmedCandidates, type SupersedeAutoApplySummary } from '../../../domains/memory/supersede/supersede-auto-apply-service.js';
import { resolveSupersedeLlm } from '../../../domains/memory/supersede/supersede-llm-resolver.js';
import { SupersedeCandidateService, type SupersedeScanSummary } from '../../../domains/memory/supersede/supersede-candidate-service.js';
import { planSupersedeScanBudget, type SupersedeScanBudgetPlan } from '../../../domains/memory/supersede/supersede-scan-budget.js';
import { createEmptyBatchJobResult, finalizeBatchJobTiming } from '../batch-scheduler/batch-scheduler-internal-helpers.js';
import type { BatchJobResult } from '../batch-scheduler/batch-scheduler-types.js';
import type { BatchSchedulerRunContext } from './batch-scheduler-run-context.js';

interface BudgetedScan {
  summary: SupersedeScanSummary | null;
  budget: SupersedeScanBudgetPlan | null;
}

/** #1957: 지난 24시간 지출이 상한에 닿았으면 쌍도 만들지 않고 끝낸다(summary null). 남은 쌍은 다음 실행(한 시간 뒤)이 맡는다. */
async function runBudgetedScan(
  db: Database.Database,
  runId: string,
  budgetUsd: number | null,
  autoApply: { includeEpisodic: boolean } | null,
): Promise<BudgetedScan> {
  const llm = await resolveSupersedeLlm();
  // 상한을 설정하지 않은 설치는 옛 동작 그대로다: 하루 한 번, 한 번에 SUPERSEDE_CANDIDATE_SCAN_MAX_PAIRS 쌍.
  // 상한은 스캔 주기와 같은 때(기동)에 한 번 읽은 값이라 설정 탭에서 바꿔도 다음 기동까지 주기와 어긋나지 않는다.
  const budget = llm && budgetUsd !== null
    ? planSupersedeScanBudget(db, {
        model: llm.model,
        budgetUsd,
        dailyPairs: resolveSupersedeMaxPairs(),
        pairsPerRun: SUPERSEDE_PAIRS_PER_RUN,
      })
    : null;
  if (budget && budget.maxPairs <= 0) {
    return { summary: null, budget };
  }
  const summary = await new SupersedeCandidateService({
    db,
    port: llm?.port ?? null,
    model: llm?.model ?? null,
  }).scan({ runId, maxPairs: budget?.maxPairs ?? resolveSupersedeMaxPairs(), autoApply });
  return { summary, budget };
}

/**
 * #1548: 대체 후보 판정. 꺼져 있으면 LLM 설정도 호출도 하지 않는다.
 * 429, 미설정, 개별 판정 실패는 job 실패가 아니라 경고다. 남은 쌍은 다음 run 이 맡는다.
 */
export async function runSupersedeCandidateScan(ctx: BatchSchedulerRunContext): Promise<BatchJobResult> {
  const result = createEmptyBatchJobResult('supersede_candidate_scan');
  try {
    if (!ctx.config.supersedeCandidateScanEnabled) {
      result.success = true;
      result.warnings.push('disabled');
      result.details = { status: 'skipped', reason: 'SUPERSEDE_CANDIDATE_SCAN_ENABLED=false' };
      return result;
    }
    if (!ctx.db) {
      result.errors.push('Database is not available');
      return result;
    }

    const runId = randomUUID();
    const autoApplyOptions = mementoConfig.supersedeApplyEnabled && mementoConfig.supersedeAutoApplyEnabled
      ? { includeEpisodic: mementoConfig.supersedeAutoApplyEpisodic }
      : null;
    let scan: BudgetedScan = { summary: null, budget: null };
    try {
      scan = await runBudgetedScan(ctx.db, runId, ctx.config.supersedeDailyBudgetUsd, autoApplyOptions);
    } catch (error) {
      result.errors.push(error instanceof Error ? error.message : String(error));
    }
    const { summary, budget } = scan;

    // #1940: 판정이 막혀(LLM 미설정, 429, 스캔 예외) 있어도 쌓인 확정 후보는 LLM 없이 적용한다. 적용 실패가 스캔 결과를 지우지 않는다.
    let autoApply: SupersedeAutoApplySummary | null = null;
    if (autoApplyOptions) {
      try {
        autoApply = autoApplyConfirmedCandidates(ctx.db, autoApplyOptions);
      } catch (error) {
        result.errors.push(`auto apply failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    result.success = result.errors.length === 0;
    result.processed = summary?.judged ?? 0;
    const budgetSkipped = !summary && budget !== null && result.errors.length === 0;
    result.details = {
      ...(summary ?? (budgetSkipped ? { status: 'skipped', reason: 'budget_exhausted' } : {})),
      runId,
      ...(budget ? { budget } : {}),
      ...(autoApply ? { autoApply } : {}),
    };
    if (summary && summary.status !== 'completed') {
      result.warnings.push(summary.status);
    }
    if (budgetSkipped) {
      result.warnings.push('budget_exhausted');
    }
    if (summary && summary.failed > 0) {
      result.warnings.push(`${summary.failed} pairs failed and will be retried next run`);
    }
    ctx.log('supersede_candidate_scan finished', result.details);
  } catch (error) {
    result.success = false;
    result.errors.push(error instanceof Error ? error.message : String(error));
  } finally {
    finalizeBatchJobTiming(result);
  }
  return result;
}
