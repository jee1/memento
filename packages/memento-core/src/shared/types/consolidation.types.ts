/**
 * Sleep consolidation (005) — 런타임/응답 타입 (DB 테이블 아님)
 */

import type { ConsolidationMode } from '../config/consolidation-mode-config.js';

export type { ConsolidationMode };

export interface ConsolidationCluster {
  ownerId: string | null;
  episodicIds: string[];
  /** 묶기의 기준이 된 일화. 유사도와 판정기가 구성원과 견준 상대라, link 모드는 관계도 이 일화에만 건다 */
  representativeId: string;
  averageSimilarity: number;
}

export interface SleepConsolidationRunResult {
  runAt: string;
  durationMs: number;
  /** summarize | link (#1627) */
  consolidationMode?: ConsolidationMode;
  clustersFound: number;
  clustersProcessed: number;
  clustersSkipped: number;
  semanticsCreated: number;
  /** 기존 시맨틱 행을 재요약·UPDATE한 횟수 */
  semanticsMerged: number;
  episodicsConsolidated: number;
  errors: Array<{ clusterId: string; error: string }>;
  /** LLM 429 등으로 이번 run 의 남은 클러스터를 처리하지 않고 중단한 경우 (#1549) */
  stoppedDueToQuota?: boolean;
  /** 판정기가 429 등으로 쌍을 채점하지 못해 이번 run 에서 뺀 군집 수. 다음 run 이 다시 맡는다 (#1944) */
  judgeDeferredClusters?: number;
  /** 이전 run이 끝나기 전에 호출되어 처리하지 않고 반환한 경우 */
  skippedDueToConcurrentRun?: boolean;
}
