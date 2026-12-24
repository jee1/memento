/**
 * 게이트에 후보를 보내고 질의 판정을 낸다. 첨부에서 나온 글은 판정기에 보내지 않고 로컬 검색 점수로 남길지 정한다 (#1937).
 * 질의에 첨부 덩어리 줄이 있으면 질의도 보내지 않는다 (#2157).
 */
import type Database from 'better-sqlite3';
import { mementoConfig } from '../../../../shared/config/index.js';
import { outboundQuery, type OutboundSplit, splitOutbound } from '../../../../shared/utils/attachment-egress.js';
import { hybridFusionRelevance } from '../../algorithms/hybrid-result-ranker.js';
import type { HybridSearchResult } from '../../algorithms/hybrid-search-types.js';
import {
  type IRelevanceGatePort,
  judgeRelevanceGate,
  type RejectionGateVerdict,
  type JudgeVerdict,
  type RelevanceGateVerdict,
} from '../../ports/relevance-gate-port.js';

/**
 * 보내지 않은 첨부 기억을 남기는 하한. 벡터 점수와 글자 점수의 평균이다.
 * 사진을 말로 찾는 질의 20개와 무관 질의 42개로 정했다. 0.47~0.54 는 찾은 장 수가 같고, 무관 질의에 섞이는 사진은 높을수록 준다.
 * finalScore 는 시각과 중요도가 섞여 오래된 첨부가 밀리므로 쓰지 않는다. 로컬 임베딩(minilm) 점수에서만 쟀다.
 */
export const UNSENT_KEEP_MIN_RELEVANCE = 0.52;
/**
 * 한 레인만 맞은 첨부 기억의 하한. 평균은 0.5 를 넘지 못해 따로 둔다.
 * 위 무관 질의에 섞인 사진 99장에서 낱말이 하나도 안 겹친 것의 벡터 점수는 0.61, 글자 점수는 0.676 이 가장 높았다.
 */
export const UNSENT_KEEP_MIN_VECTOR = 0.65;
export const UNSENT_KEEP_MIN_TEXT = 0.7;

type GateCandidate = Pick<HybridSearchResult, 'id' | 'content' | 'textScore' | 'vectorScore'>;

function staysUnsent({ textScore, vectorScore }: GateCandidate): boolean {
  return hybridFusionRelevance(textScore, vectorScore, 0.5, 0.5) >= UNSENT_KEEP_MIN_RELEVANCE
    || vectorScore >= UNSENT_KEEP_MIN_VECTOR
    // 임베딩이 아직 없거나 서비스가 멈춰 벡터 점수가 없다
    || (!vectorScore && textScore >= UNSENT_KEEP_MIN_TEXT);
}

export interface JudgedGateCandidates<T extends GateCandidate = GateCandidate> {
  /** 판정한 후보. 앞 windowSize 건과, 그 안의 첨부 기억만큼 더 채운 보낼 수 있는 후보다 */
  candidates: T[];
  /** candidates 와 순서가 같다. 보내지 않은 후보는 NaN */
  scores: number[];
  /** 보낸 후보만의 판정 */
  verdict: RelevanceGateVerdict;
  /** 응답에 싣는 판정. 보낸 후보가 모두 기각돼도 남긴 첨부 기억이 있으면 passed */
  outcome: Exclude<RejectionGateVerdict, 'off'>;
  /** 남긴 첨부 기억을 셈에 넣지 않은 판정. 기각률은 이것으로 센다 */
  judgeVerdict: JudgeVerdict;
  withheld: number;
  /** 보내지 않았고 로컬 점수로 남긴 후보 */
  keptUnsentIds: ReadonlySet<string>;
}

/**
 * ranked 의 앞 windowSize 건을 판정한다. 그 안에 첨부 기억이 있으면 아래 순위의 보낼 수 있는 후보로 채워 묻는 수를 맞춘다.
 * 첨부 기억이 앞자리를 다 차지했다고 묻지도 않고 기각하지 않게 한다. 남길 첨부 기억은 앞 windowSize 건에서만 고른다
 * 질의를 보낼 수 없으면 앞 windowSize 건을 모두 보내지 않은 후보로 다룬다 (#2157)
 */
export async function judgeGateCandidates<T extends GateCandidate>(
  gate: IRelevanceGatePort,
  db: Database.Database,
  query: string,
  ranked: readonly T[],
  windowSize = ranked.length,
): Promise<JudgedGateCandidates<T>> {
  const sentQuery = outboundQuery(query);
  const docs = ranked.map((item) => ({ id: item.id, content: item.content ?? '' }));
  const split: OutboundSplit<(typeof docs)[number]> =
    sentQuery === null ? { sendable: [], withheld: docs } : splitOutbound(db, docs);
  const inWindow = new Set(ranked.slice(0, windowSize).map((item) => item.id));
  const sendable = split.sendable.slice(0, windowSize);
  const withheld = split.withheld.filter((doc) => inWindow.has(doc.id));
  const sentIds = new Set(sendable.map((doc) => doc.id));
  const sentScores = sentQuery !== null && sendable.length > 0
    ? await gate.score(sentQuery, sendable.map((doc) => doc.content))
    : [];
  const scoreById = new Map(sendable.map((doc, index) => [doc.id, sentScores[index] ?? Number.NaN]));

  const withheldIds = new Set(withheld.map((doc) => doc.id));
  const candidates = ranked.filter((item) => sentIds.has(item.id) || withheldIds.has(item.id));
  const keptUnsentIds = new Set(
    candidates
      .filter((item) => withheldIds.has(item.id) && staysUnsent(item))
      .map((item) => item.id),
  );
  const judged = judgeRelevanceGate(
    sentScores,
    mementoConfig.searchRejectionGateThreshold,
    mementoConfig.searchRejectionGateOnError,
  );
  // 보낸 후보가 하나도 없으면 물어보지 못한 것이지 게이트 장애가 아니다. 로컬 점수로만 정한다
  const verdict = sendable.length > 0 ? judged : { ...judged, rejected: true };

  return {
    candidates,
    scores: candidates.map((item) => scoreById.get(item.id) ?? Number.NaN),
    verdict,
    outcome: verdict.rejected && keptUnsentIds.size > 0 ? 'passed' : outcomeOf(verdict),
    judgeVerdict: sendable.length > 0 ? outcomeOf(verdict) : 'not_asked',
    withheld: withheld.length,
    keptUnsentIds,
  };
}

function outcomeOf(verdict: RelevanceGateVerdict): JudgedGateCandidates['outcome'] {
  if (verdict.rejected) {
    return 'rejected';
  }
  return verdict.topScore === null ? 'fail_open' : 'passed';
}
