/**
 * 검색 후보가 질의에 실제로 관련 있는지 판정하는 기각 게이트 포트.
 * 네트워크·설정 없이 순수 타입·판정 함수만 정의한다.
 * #1095
 */

import type { OutboundText } from '../../../shared/utils/attachment-egress.js';

/**
 * 후보 문서마다 "이 문서가 질의에 대한 유효한 맥락이나 답을 담고 있는가"의 확률 P(0~1)를 돌려준다.
 * 반환 배열은 `docs`와 길이와 순서가 같아야 한다.
 * 구현체가 일부 후보를 점수화하지 못하면 그 자리에 `Number.NaN`을 넣는다. 배열을 짧게 반환하면 안 된다.
 */
export interface IRelevanceGatePort {
  score(query: OutboundText, docs: OutboundText[]): Promise<number[]>;
}

export interface RelevanceGateVerdict {
  /** 질의를 기각해야 하면 true — 호출자는 결과 0건을 반환한다 */
  rejected: boolean;
  /** 후보 점수 중 최댓값. 점수가 하나도 없으면 null */
  topScore: number | null;
  /** 판정에 쓴 임계값 */
  threshold: number;
  /** 점수를 얻지 못한 후보 수 (NaN 개수) */
  unscored: number;
}

export const REJECTION_GATE_VERDICTS = ['rejected', 'passed', 'fail_open', 'off'] as const;

export type RejectionGateVerdict = (typeof REJECTION_GATE_VERDICTS)[number];

/** 보낸 후보만의 판정. 'not_asked' 는 후보가 모두 첨부 기억이거나 질의에 첨부 덩어리 줄이 있어 묻지 않은 질의다 (#1937, #2157) */
export type JudgeVerdict = Exclude<RejectionGateVerdict, 'off'> | 'not_asked';

/** 기각률 분모용 채점 판정. `off`(미부착)·`fail_open`(점수 없음)은 제외. */
export const REJECTION_GATE_DECIDED_VERDICTS = REJECTION_GATE_VERDICTS.filter(
  (verdict): verdict is 'rejected' | 'passed' =>
    verdict === 'rejected' || verdict === 'passed',
);

/**
 * #1191 검색 응답에 싣는 게이트 판정. 로그를 못 보는 호출자가 fail-open 통과와 정상 통과를 가른다.
 * 'off' = 게이트 미부착. 게이트가 붙어 있어도 후보가 0건이면 게이트를 타지 않으므로 이 값 자체가 없다.
 */
export interface RelevanceGateOutcome {
  verdict: RejectionGateVerdict;
  top_score: number | null;
  unscored: number;
  /** 판정기에 보내지 않은 후보 수 (#1937). 없으면 칸도 없다 */
  withheld?: number;
  /** withheld 가 있을 때만. 남긴 첨부 기억 때문에 verdict 가 passed 여도 판정기의 답은 여기 남는다 */
  judge_verdict?: JudgeVerdict;
}

/** 게이트가 본 후보 하나. 점수를 못 얻었거나 보내지 않았으면 score 가 null 이다 */
export interface GateItemScore {
  id: string;
  score: number | null;
  /** 보내지 않았고 로컬 검색 점수로 남긴 후보 (#1937) */
  kept_unsent?: true;
}

/** 판정기가 채점하는 후보 수. 임계값을 이 조건(상위 10건)에서 맞췄다. */
export const GATE_WINDOW = 10;

/** shared/config 단일 출처. 도메인 소비자는 이 re-export를 써도 된다. */
export { DEFAULT_RELEVANCE_GATE_THRESHOLD } from '../../../shared/config/constants.js';

/**
 * #1125 게이트가 점수를 하나도 얻지 못했을 때의 정책.
 * 'open'  = 기각하지 않는다 (기본). 게이트 장애가 검색 실패로 번지지 않는다.
 * 'closed'= 기각한다. 무관 질의는 확실히 막히지만 게이트 장애 때 관련 질의도 0건이 된다.
 */
type RelevanceGateOnError = 'open' | 'closed';

/**
 * 게이트 판정(`judgeRelevanceGate`)은 질의 단위다. 후보별 점수는 응답
 * `gate_item_scores` 로 넘기고, `memory_injection` 항목 필터(#1682)가 쓴다.
 * #1680 1단계는 후보별 필터(임계 0.5)로 주입 항목 무관 비율을 쟀다.
 */
export function judgeRelevanceGate(
  scores: number[],
  threshold: number,
  onError: RelevanceGateOnError = 'open',
): RelevanceGateVerdict {
  const validScores = scores.filter((s) => Number.isFinite(s));
  const unscored = scores.length - validScores.length;

  if (validScores.length === 0) {
    return {
      // #1125 점수를 하나도 못 얻었다. 정책에 따라 통과시키거나 기각한다.
      rejected: onError === 'closed',
      topScore: null,
      threshold,
      unscored,
    };
  }

  const topScore = Math.max(...validScores);

  return {
    rejected: topScore < threshold,
    topScore,
    threshold,
    unscored,
  };
}
