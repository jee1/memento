/**
 * 텍스트 검색과 벡터 검색을 결합하여 검색 정확도와 포괄성을 동시에 확보합니다.
 * 세부 실행, 랭킹 컨텍스트, 보조 구현은 하위 모듈에 둡니다.
 */

import Database from 'better-sqlite3';
import { getRankingVersion, getRankingWeights } from '../../../shared/config/ranking-weights-loader.js';
import type { EmbeddingProvider } from '../../../shared/types/embedding.types.js';
import type { StoredEmbeddingProviderStats } from '../../../shared/types/search.types.js';
import { UnifiedEmbeddingService } from '../../embedding/index.js';
import { MemoryEmbeddingService } from '../../embedding/index.js';
import { RelationGraph } from '../../relation/services/relation-graph.js';
import { AdaptiveWeightCalculator } from './adaptive-weight-calculator.js';
import { HybridResultRanker } from './hybrid-result-ranker.js';
import {
  HybridVectorSearchExecutor,
  resolveHybridVectorPrefetchLimit,
  resolveQueryUnifiedEmbeddingForHybridSearch,
} from './hybrid-vector-search-executor.js';
import { ProceduralMemoryMatcher } from './procedural-memory-matcher.js';
import { SearchEngine } from './search-engine.js';
import { SearchError, SearchErrorType } from './search-error.js';
import { SearchLogger } from './search-logger.js';
import { SearchRanking } from './search-ranking.js';
import { SearchResultCombiner } from './search-result-combiner.js';
import { getVectorSearchEngine } from './vector-search-engine.js';
import { collectResultIds } from './hybrid-search-outcome-utils.js';
import { backfillTextOnlyVectorResults, backfillVectorOnlyTextResults } from './hybrid-vector-backfill.js';
import { HYBRID_SEARCH } from '../../../shared/config/constants.js';
import { toNfc } from '../../../shared/utils/unicode-nfc.js';
import type {
  HybridLaneMs,
  HybridSearchQuery,
  HybridSearchResult,
  HybridWeights,
  IAdaptiveWeightCalculator,
  IEmbeddingService,
  IProceduralMemoryMatcher,
  ISearchLogger,
  ISearchResultCombiner,
  ITextSearchEngine,
  IVectorSearchEngine,
} from './hybrid-search-types.js';
import type { IRelevanceGatePort } from '../ports/relevance-gate-port.js';
import { judgeRelevanceGate, type RelevanceGateOutcome } from '../ports/relevance-gate-port.js';
import { mementoConfig } from '../../../shared/config/index.js';
import type { RepositoryProvider } from '../../../shared/ports/repository-provider.port.js';

export {
  resolveHybridVectorPrefetchLimit,
  resolveQueryUnifiedEmbeddingForHybridSearch,
  SearchError,
  SearchErrorType,
  AdaptiveWeightCalculator,
  
  SearchResultCombiner,
};

export type {
  HybridSearchQuery,
  HybridSearchResult,
  IAdaptiveWeightCalculator,
  IEmbeddingService,
  IProceduralMemoryMatcher,
  ISearchLogger,
  ISearchResultCombiner,
  ITextSearchEngine,
  IVectorSearchEngine,
} from './hybrid-search-types.js';

/** 판정기가 채점하는 후보 수. 임계값을 이 조건(상위 10건)에서 맞췄다. */
const GATE_WINDOW = 10;

export class HybridSearchEngine {
  private readonly defaultVectorWeight = 0.6;
  private readonly defaultTextWeight = 0.4;
  private searchStats: Map<string, { textHits: number; vectorHits: number; totalSearches: number }> = new Map();
  private ranking: SearchRanking;
  private relationGraph: RelationGraph | null = null;
  private proceduralMemoryMatcher: IProceduralMemoryMatcher;
  private vectorExecutor: HybridVectorSearchExecutor;
  private resultRanker: HybridResultRanker;
  private readonly rankingVersion: string;

  constructor(
    repositories: RepositoryProvider,
    private textSearchEngine: ITextSearchEngine,
    private embeddingService: IEmbeddingService,
    private vectorSearchEngine: IVectorSearchEngine,
    private resultCombiner: ISearchResultCombiner,
    private weightCalculator: IAdaptiveWeightCalculator,
    private logger: ISearchLogger,
    private queryEmbeddingService: UnifiedEmbeddingService = new UnifiedEmbeddingService(),
    relationGraph?: RelationGraph,
    proceduralMemoryMatcher?: IProceduralMemoryMatcher
  ) {
    this.proceduralMemoryMatcher = proceduralMemoryMatcher ?? new ProceduralMemoryMatcher();
    const config = getRankingWeights();
    this.rankingVersion = getRankingVersion();
    this.ranking = new SearchRanking({
      relevance: config.ranking_weights.alpha,
      recency: config.ranking_weights.beta,
      importance: config.ranking_weights.gamma,
      zeta_fb: config.ranking_weights.zeta_fb ?? 0.05,
    });
    this.relationGraph = relationGraph || null;
    this.vectorExecutor = new HybridVectorSearchExecutor(
      this.embeddingService,
      this.vectorSearchEngine,
      this.queryEmbeddingService,
      this.logger,
      db => this.detectAllStoredEmbeddingProviders(db),
      (query, searchId, preferredProvider) =>
        this.generateQueryVector(query, searchId, preferredProvider)
    );
    this.resultRanker = new HybridResultRanker(
      this.resultCombiner,
      this.ranking,
      this.proceduralMemoryMatcher,
      () => this.relationGraph,
      repositories
    );
  }

  setRelationGraph(relationGraph: RelationGraph | null): void {
    this.relationGraph = relationGraph;
  }

  /** #1095 기각 게이트. null 이면 게이트 없음 — 현행 동작 그대로다. */
  private rejectionGate: IRelevanceGatePort | null = null;

  setRejectionGate(gate: IRelevanceGatePort | null): void {
    this.rejectionGate = gate;
  }

  getRankingVersion(): string {
    return this.rankingVersion;
  }

  async search(
    db: Database.Database,
    rawQuery: HybridSearchQuery
  ): Promise<{
    items: HybridSearchResult[];
    total_count: number;
    query_time: number;
    text_count?: number;
    vector_count?: number;
    fallback_used?: boolean;
    rejection_gate?: RelevanceGateOutcome;
    /** #1682 게이트가 채점한 top-10 (id, score). NaN 은 null. 게이트를 탄 경우만. */
    gate_item_scores?: Array<{ id: string; score: number | null }>;
    stage_ms: HybridLaneMs;
    query_embedding_providers?: EmbeddingProvider[];
    union_count: number;
    reranked_count: number;
    tfidf_query_embedding_fallback?: boolean;
    tfidf_query_embedding_fallback_providers?: EmbeddingProvider[];
    candidate_funnel?: {
      raw_text: string[];
      text_topN: string[];
      raw_vector: string[];
      thresholded_vector: string[];
      union: string[];
      final_top10: string[];
      vector_threshold: number;
      vector_prefetch: number;
      text_weight: number;
      vector_weight: number;
    };
  }> {
    const searchId = this.generateSearchId();
    const startTime = process.hrtime.bigint();
    // recall, memory_injection, 에이전트 맥락 주입, 앵커 대체 검색이 모두 여기로 온다. 검색어를 저장 글과 같은 NFC 로 맞춘다
    const query: HybridSearchQuery = { ...rawQuery, query: toNfc(rawQuery.query) };

    try {
      this.logger.logSearchStart(searchId, query);
      const weights = this.calculateAdaptiveWeights(query);
      this.logger.logSearchStep(searchId, '적응형 가중치 계산 완료', weights);
      this.logRankingExperimentIfApplicable(searchId, query, weights);

      const outputLimit = query.limit || 10;
      // #2003 판정기는 융합 상위 10건을 본다. limit 이 작아도 10건 기준으로 뽑고 판정 뒤에 limit 으로 자른다.
      const retrievalQuery = this.rejectionGate && outputLimit < GATE_WINDOW ? { ...query, limit: GATE_WINDOW } : query;

      const vectorPromise = this.vectorExecutor.execute(db, retrievalQuery, searchId);
      const textPromise = this.executeTextSearch(db, retrievalQuery, searchId);
      const [textOut, vectorOut] = await Promise.all([textPromise, vectorPromise]);
      const textResults = textOut.items;
      const unionCount = new Set(
        [...textResults, ...vectorOut.results]
          .map(result => (result as { id?: unknown }).id)
          .filter((id): id is string => typeof id === 'string')
      ).size;
      // #1021 텍스트 레인에만 잡힌 후보의 벡터 유사도를 저장된 임베딩으로 채운다.
      // 후보 집합(임계값·prefetch)은 그대로 두고 융합 점수 입력만 바로잡는다.
      // vectorOut.results 는 진단용 수치(vector_count, candidate_funnel)가 참조하므로 건드리지 않는다.
      const backfilledVector = backfillTextOnlyVectorResults(
        db,
        textResults,
        vectorOut.results,
        vectorOut.query_embeddings ?? []
      );
      const vectorResultsForCombine = backfilledVector.length > 0
        ? [...vectorOut.results, ...backfilledVector]
        : vectorOut.results;
      // #1814 반대 방향: 벡터 레인에만 잡힌 후보도 같은 FTS5 질의에 걸리면 BM25 점수를 채운다.
      // LIKE/id 필터 등 FTS 를 안 쓴 텍스트 레인과 BM25 척도가 섞이지 않게 건너뛴다 (#1816).
      const backfilledText = textOut.used_fts_query
        ? backfillVectorOnlyTextResults(db, query.query, textResults, vectorOut.results)
        : [];
      const textResultsForCombine = backfilledText.length > 0
        ? [...textResults, ...backfilledText]
        : textResults;
      let finalResults: HybridSearchResult[] = await this.resultRanker.combineAndSortResults(
        textResultsForCombine,
        vectorResultsForCombine,
        weights,
        retrievalQuery.limit || 10,
        db,
        query.includeRelations || false,
        query
      );

      // #1191 게이트 판정을 응답에도 싣는다. 미부착이면 'off', 후보 0건이라 안 탔으면 없음.
      let rejectionGateOutcome: RelevanceGateOutcome | undefined = this.rejectionGate ? undefined : { verdict: 'off', top_score: null, unscored: 0 };
      let gateMs: number | undefined;
      // #1682 memory_injection 항목 필터용. 게이트를 탄 경우에만 채운다(recall 항목에는 붙이지 않음).
      let gateItemScores: Array<{ id: string; score: number | null }> | undefined;
      // #1095 기각 게이트: 후보 최고 점수가 임계값 미만이면 질의 전체를 기각한다.
      // finalResults 를 재할당하므로 아래 logData·finalIds·return 이 모두 자동으로 따라간다.
      if (this.rejectionGate && finalResults.length > 0) {
        // 임계값은 top-10 안의 최고 점수로 교정한다. 후보를 더 넣으면 최고 점수가
        // 올라가기만 해서 기각이 느슨해진다. 측정한 조건 그대로 상위 10건만 본다.
        const gateCandidates = finalResults.slice(0, GATE_WINDOW);
        const gateDocs = gateCandidates.map((item) => item.content ?? '');
        const gateStart = process.hrtime.bigint();
        const gateScores = await this.rejectionGate.score(query.query, gateDocs);
        gateMs = Number(process.hrtime.bigint() - gateStart) / 1_000_000;
        const verdict = judgeRelevanceGate(
          gateScores,
          mementoConfig.searchRejectionGateThreshold,
          mementoConfig.searchRejectionGateOnError,
        );
        // #922 어떤 후보가 몇 점을 받았는지 세 경로 모두에 남긴다. 본문은 넣지 않는다 —
        // id 로 되짚을 수 있고 검색 로그에 기억 본문이 새어 나가면 안 된다.
        // 점수화하지 못한 후보는 NaN 이고 JSON 직렬화에서 null 로 나간다.
        const gateScorePairs = gateCandidates.map((item, index) => ({
          id: item.id,
          score: gateScores[index] ?? Number.NaN,
        }));
        gateItemScores = gateScorePairs.map((pair) => ({
          id: pair.id,
          score: Number.isFinite(pair.score) ? pair.score : null,
        }));
        rejectionGateOutcome = {
          verdict: verdict.rejected ? 'rejected' : verdict.topScore === null ? 'fail_open' : 'passed',
          top_score: verdict.topScore,
          unscored: verdict.unscored,
        };
        if (verdict.rejected) {
          this.logger.logSearchStep(searchId, '기각 게이트: 질의 기각', {
            topScore: verdict.topScore,
            threshold: verdict.threshold,
            unscored: verdict.unscored,
            candidates: gateDocs.length,
            scores: gateScorePairs,
          });
          finalResults = [];
        } else if (verdict.topScore === null) {
          // #1125 게이트가 유효 점수를 하나도 얻지 못해 질의를 그대로 통과시켰다 (fail-open).
          // 기각 경로에만 로그가 있으면 이 경로가 조용해서, 무관 질의가 통과한 사실을
          // 사후에 알아낼 방법이 없다. searchId 로 질의 원문 로그와 이어 볼 수 있다.
          this.logger.logSearchStep(searchId, '기각 게이트: 점수 없음 통과 (fail-open)', {
            threshold: verdict.threshold,
            unscored: verdict.unscored,
            candidates: gateDocs.length,
            scores: gateScorePairs,
          });
        } else {
          // #922 통과도 계측한다. 지금까지 기각만 로그가 있어서 「무엇이 임계값을 넘겼나」를
          // 사후에 알 방법이 없었다. 임계값 조정이든 재랭커 도입이든 통과 쪽 점수 분포가 근거다.
          this.logger.logSearchStep(searchId, '기각 게이트: 통과', {
            topScore: verdict.topScore,
            threshold: verdict.threshold,
            unscored: verdict.unscored,
            candidates: gateDocs.length,
            scores: gateScorePairs,
          });
        }
      }

      finalResults = finalResults.slice(0, outputLimit);

      this.updateSearchStats(query.query, textResults.length, vectorOut.results.length);
      const queryTime = this.calculateQueryTime(startTime);
      const logData: { items: unknown[]; total_count: number; experiment_id?: string } = {
        items: finalResults,
        total_count: finalResults.length,
        ...(query.experiment_id ? { experiment_id: query.experiment_id } : {}),
      };
      this.logger.logSearchComplete(searchId, logData, queryTime);

      const rawText = collectResultIds(textResults as Array<{ id?: unknown }>);
      const limit = query.limit || 10;
      const textTopN = rawText.slice(0, limit);
      const rawVector = vectorOut.raw_ids ?? [];
      const thresholdedVector = vectorOut.thresholded_ids ?? collectResultIds(vectorOut.results);
      const unionIds = [...new Set([...rawText, ...thresholdedVector])];
      const finalIds = collectResultIds(finalResults);

      return {
        items: finalResults,
        total_count: finalResults.length,
        query_time: queryTime,
        text_count: textResults.length,
        vector_count: vectorOut.results.length,
        union_count: unionCount,
        reranked_count: finalResults.length,
        fallback_used: vectorOut.fallback_used,
        ...(rejectionGateOutcome ? { rejection_gate: rejectionGateOutcome } : {}),
        ...(gateItemScores ? { gate_item_scores: gateItemScores } : {}),
        stage_ms: {
          text_ms: textOut.text_ms,
          ...(vectorOut.embedding_ms !== undefined ? { embedding_ms: vectorOut.embedding_ms } : {}),
          ...(vectorOut.vector_ms !== undefined ? { vector_ms: vectorOut.vector_ms } : {}),
          ...(gateMs !== undefined ? { gate_ms: gateMs } : {}),
        },
        query_embedding_providers: vectorOut.query_embedding_providers,
        tfidf_query_embedding_fallback: vectorOut.tfidf_query_embedding_fallback,
        tfidf_query_embedding_fallback_providers: vectorOut.tfidf_query_embedding_fallback_providers,
        candidate_funnel: {
          raw_text: rawText,
          text_topN: textTopN,
          raw_vector: rawVector,
          thresholded_vector: thresholdedVector,
          union: unionIds,
          final_top10: finalIds,
          vector_threshold: HYBRID_SEARCH.HYBRID_VECTOR_THRESHOLD,
          vector_prefetch: resolveHybridVectorPrefetchLimit(retrievalQuery.limit),
          text_weight: weights.textWeight,
          vector_weight: weights.vectorWeight,
        },
      };
    } catch (error) {
      this.logger.logSearchError(searchId, error, query);
      throw error;
    }
  }

  async getSearchStats(db: Database.Database): Promise<{
    textSearchAvailable: boolean;
    vectorSearchAvailable: boolean;
    embeddingStats: unknown;
    searchStats: Map<string, { textHits: number; vectorHits: number; totalSearches: number }>;
  }> {
    const embeddingStats = await this.embeddingService.getEmbeddingStats(db);

    return {
      textSearchAvailable: true,
      vectorSearchAvailable: this.embeddingService.isAvailable(),
      embeddingStats,
      searchStats: this.searchStats,
    };
  }

  isEmbeddingAvailable(): boolean {
    return this.embeddingService.isAvailable();
  }

  private async executeTextSearch(
    db: Database.Database,
    query: HybridSearchQuery,
    searchId: string
  ): Promise<{ items: unknown[]; text_ms: number; used_fts_query: boolean }> {
    try {
      const textSearchStart = process.hrtime.bigint();
      this.logger.logSearchStep(searchId, '텍스트 검색 시작', { query: query.query });

      const textSearchResult = await this.textSearchEngine.search(db, {
        query: query.query,
        filters: query.filters,
        limit: (query.limit || 10) * 2,
        omit_feedback_in_ranking: true,
      });

      const textSearchTime = Number(process.hrtime.bigint() - textSearchStart) / 1_000_000;
      this.logger.logSearchStep(searchId, '텍스트 검색 완료', {
        resultCount: textSearchResult.items.length,
        searchTime: `${textSearchTime.toFixed(2)}ms`,
        used_fts_query: textSearchResult.used_fts_query,
      });

      return {
        items: textSearchResult.items,
        text_ms: textSearchTime,
        used_fts_query: textSearchResult.used_fts_query,
      };
    } catch (error) {
      throw new SearchError(
        SearchErrorType.TEXT_SEARCH_FAILED,
        '텍스트 검색 실행 중 오류가 발생했습니다',
        error instanceof Error ? error : new Error(String(error)),
        { query: query.query, searchId }
      );
    }
  }

  private calculateAdaptiveWeights(query: HybridSearchQuery): HybridWeights & {
    originalVector: number;
    originalText: number;
  } {
    const vectorWeight = query.vectorWeight ?? this.defaultVectorWeight;
    const textWeight = query.textWeight ?? this.defaultTextWeight;
    const adaptiveWeights = this.weightCalculator.calculateWeights(query.query || '', vectorWeight, textWeight);

    return {
      vectorWeight: adaptiveWeights.vectorWeight,
      textWeight: adaptiveWeights.textWeight,
      originalVector: vectorWeight,
      originalText: textWeight,
    };
  }

  private logRankingExperimentIfApplicable(
    searchId: string,
    query: HybridSearchQuery,
    weights: HybridWeights & { originalVector: number; originalText: number }
  ): void {
    if (!query.experiment_id) {
      return;
    }

    const config = getRankingWeights();
    const variant = {
      ranking_weights: {
        alpha: config.ranking_weights.alpha,
        beta: config.ranking_weights.beta,
        gamma: config.ranking_weights.gamma,
      },
      adaptive_weights: {
        vectorWeight: weights.vectorWeight,
        textWeight: weights.textWeight,
      },
    };

    if (this.logger.logExperiment) {
      this.logger.logExperiment(searchId, query.experiment_id, variant);
    } else {
      this.logger.logSearchStep(searchId, '실험 파라미터', {
        experiment_id: query.experiment_id,
        variant,
      });
    }
  }

  private async detectAllStoredEmbeddingProviders(
    db: Database.Database
  ): Promise<StoredEmbeddingProviderStats[]> {
    return this.vectorExecutor.detectAllStoredEmbeddingProviders(db);
  }

  private async generateQueryVector(
    query: string,
    searchId: string,
    preferredProvider: EmbeddingProvider
  ): Promise<{ embedding: number[]; actualProvider: EmbeddingProvider }> {
    return this.vectorExecutor.generateQueryVector(query, searchId, preferredProvider);
  }

  private updateSearchStats(query: string, textHits: number, vectorHits: number): void {
    const queryKey = this.normalizeQuery(query);
    const stats = this.searchStats.get(queryKey) || { textHits: 0, vectorHits: 0, totalSearches: 0 };

    stats.textHits += textHits;
    stats.vectorHits += vectorHits;
    stats.totalSearches += 1;

    this.searchStats.set(queryKey, stats);
  }

  private normalizeQuery(query: string): string {
    if (!query) {
      return '';
    }
    return query.toLowerCase().trim().replace(/\s+/g, ' ');
  }

  private calculateQueryTime(startTime: bigint): number {
    return Number(process.hrtime.bigint() - startTime) / 1_000_000;
  }

  private generateSearchId(): string {
    return `search_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  }
}

export function createHybridSearchEngine(
  repositories: RepositoryProvider,
  textSearchEngine?: ITextSearchEngine,
  embeddingService?: IEmbeddingService,
  vectorSearchEngine?: IVectorSearchEngine,
  resultCombiner?: ISearchResultCombiner,
  weightCalculator?: IAdaptiveWeightCalculator,
  logger?: ISearchLogger
): HybridSearchEngine {
  const memEmb = embeddingService ?? new MemoryEmbeddingService();
  const queryUnified = resolveQueryUnifiedEmbeddingForHybridSearch(memEmb);
  return new HybridSearchEngine(
    repositories,
    textSearchEngine ?? new SearchEngine(repositories),
    memEmb,
    vectorSearchEngine ?? getVectorSearchEngine(),
    resultCombiner ?? new SearchResultCombiner(),
    weightCalculator ?? new AdaptiveWeightCalculator(),
    logger ?? new SearchLogger(),
    queryUnified
  );
}
