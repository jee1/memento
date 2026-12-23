import type { RelevanceGateOutcome } from '../../search/index.js';
import { SEARCH_QUALITY_EXTRA_KEYS } from './extra-keys.js';

/** 판정은 판정기의 답을 적는다. 남긴 첨부 기억이 바꾼 판정을 적으면 기각률이 움직인다 (#1937) */
export function rejectionGateTelemetryExtra(
  gate: Pick<RelevanceGateOutcome, 'verdict' | 'top_score' | 'withheld' | 'judge_verdict'> | undefined,
): Record<string, string | number | null> {
  if (gate === undefined) return {};
  return {
    [SEARCH_QUALITY_EXTRA_KEYS.rejection_gate_verdict]: gate.judge_verdict ?? gate.verdict,
    [SEARCH_QUALITY_EXTRA_KEYS.rejection_gate_top_score]: gate.top_score,
    ...(gate.withheld ? { [SEARCH_QUALITY_EXTRA_KEYS.rejection_gate_withheld]: gate.withheld } : {}),
  };
}
