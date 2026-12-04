import type Database from 'better-sqlite3';
import { DAY_MS } from '../../../shared/utils/date.js';

/** 백만 토큰당 USD. 여기 없는 모델은 달러로 못 재서 24시간 쌍 수 상한이 걸린다. */
const MODEL_PRICES_USD_PER_MTOK: Readonly<Record<string, { input: number; output: number }>> = {
  'claude-haiku-5-5': { input: 0.1, output: 0.5 },
};

/** 날짜 붙은 모델 id(claude-haiku-5-5-20261001)도 같은 단가로 본다. */
function priceOf(model: string): { input: number; output: number } | undefined {
  return MODEL_PRICES_USD_PER_MTOK[model.replace(/-\d{8}$/, '')];
}

/** 토큰을 모르는 시도와 측정 기록이 없는 첫날의 쌍당 비용. 2026-11-27~12-03 운영 772건 합계 0.40달러에서 올림. */
const FALLBACK_PAIR_COST_USD = 0.0005;
/** 이 수 미만의 표본으로는 쌍당 평균을 믿지 않는다. */
const MIN_SAMPLE_FOR_AVERAGE = 5;

export interface SupersedeScanBudgetInput {
  model: string;
  /** 24시간 USD 상한. 단가표에 있는 모델에만 쓴다. */
  budgetUsd: number;
  /** 24시간 쌍 수 상한. 단가표에 없는 모델에만 쓴다. */
  dailyPairs: number;
  pairsPerRun: number;
  now?: Date;
}

export interface SupersedeScanBudgetPlan {
  mode: 'usd' | 'pairs';
  /** 이번 실행이 판정할 쌍의 최대 수. 0 이면 쌍 만들기도 하지 않는다. */
  maxPairs: number;
  spentUsd: number;
  attemptsLast24h: number;
}

interface AttemptRow {
  model: string;
  input_tokens: number | null;
  output_tokens: number | null;
  usage_unknown: number;
}

function attemptCostUsd(row: AttemptRow): number | null {
  const price = priceOf(row.model);
  if (!price || row.usage_unknown === 1 || row.input_tokens === null || row.output_tokens === null) {
    return null;
  }
  return (row.input_tokens * price.input + row.output_tokens * price.output) / 1_000_000;
}

/**
 * #1957: 지난 24시간의 판정 기록으로 이번 실행의 쌍 수를 정한다. 날짜 경계 없이 슬라이딩이고, 기록이 DB 에 있어 재기동에 초기화되지 않는다.
 * 비용을 못 재는 시도는 0달러가 아니라 쌍당 평균(없으면 FALLBACK_PAIR_COST_USD)으로 센다.
 * 판정 기록(memory_supersede_candidate)이 사용량 기록보다 많으면 그쪽을 따른다. 사용량 기록이 빠져도 상한이 뚫리지 않는다.
 * 지금 쓰는 모델의 기록만 센다(제공자를 바꾼 날 옛 모델의 쌍이 새 모델의 상한을 먹지 않는다). 달러로 셀 때 429 는 과금되지 않아 뺀다.
 */
export function planSupersedeScanBudget(db: Database.Database, input: SupersedeScanBudgetInput): SupersedeScanBudgetPlan {
  const since = new Date((input.now ?? new Date()).getTime() - DAY_MS).toISOString();
  const priced = priceOf(input.model) !== undefined;
  if (input.budgetUsd <= 0) {
    // 0 은 모델과 상관없이 판정하지 않는다. 기록을 읽지 않고 끝낸다.
    return { mode: priced ? 'usd' : 'pairs', maxPairs: 0, spentUsd: 0, attemptsLast24h: 0 };
  }
  const attempts = db
    .prepare(
      `SELECT model, input_tokens, output_tokens, usage_unknown FROM llm_usage_attempt
       WHERE feature = 'supersede_judge' AND model = ? AND created_at >= ?${priced ? " AND outcome != 'rate_limited'" : ''}`,
    )
    .all(input.model, since) as AttemptRow[];
  const judged = (
    db.prepare('SELECT COUNT(*) AS n FROM memory_supersede_candidate WHERE model = ? AND created_at >= ?').get(input.model, since) as { n: number }
  ).n;
  const attemptsLast24h = Math.max(attempts.length, judged);

  if (!priced) {
    return {
      mode: 'pairs',
      maxPairs: Math.max(0, Math.min(input.pairsPerRun, input.dailyPairs - attemptsLast24h)),
      spentUsd: 0,
      attemptsLast24h,
    };
  }

  const known = attempts.map(attemptCostUsd).filter((cost): cost is number => cost !== null);
  const pairCost = known.length >= MIN_SAMPLE_FOR_AVERAGE ? known.reduce((a, b) => a + b, 0) / known.length : FALLBACK_PAIR_COST_USD;
  const attemptsCost = known.reduce((a, b) => a + b, 0) + (attempts.length - known.length) * pairCost;
  const spentUsd = Math.max(attemptsCost, judged * pairCost);
  return {
    mode: 'usd',
    maxPairs: Math.max(0, Math.min(input.pairsPerRun, Math.floor((input.budgetUsd - spentUsd) / pairCost + 1e-9))),
    spentUsd,
    attemptsLast24h,
  };
}
