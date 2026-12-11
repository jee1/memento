/**
 * FTS5와 랭킹 알고리즘을 결합하여 검색 정확도와 성능을 동시에 확보합니다.
 * 전문 검색 인덱스(FTS5)로 빠른 검색을 수행하고, 다차원 랭킹 알고리즘으로 관련성 높은 결과를 제공합니다.
 */

import Database from 'better-sqlite3';
import { mcpLogger } from '../../../shared/utils/mcp-logger.js';
import { toNfc } from '../../../shared/utils/unicode-nfc.js';
import type { MemorySearchResult } from '../../../shared/types/search.types.js';
import { requireRepositoryProvider, type RepositoryProvider } from '../../../shared/ports/repository-provider.port.js';
import { SearchRanking } from './search-ranking.js';
import { SearchEngineFtsAvailability } from './search-engine/search-engine-fts-availability.js';
import { buildFTSQuery as buildFTSQueryImpl } from './search-engine/search-engine-fts-query.js';
import { applyRanking as applyRankingImpl } from './search-engine/search-engine-ranking.js';
import { buildSearchStatement } from './search-engine/search-engine-sql-builder.js';
import { recordSearchSqlDuration } from './search-engine/slow-search-monitor.js';
import type { SearchEngineRow, SearchQuery } from './search-engine/search-engine.types.js';

export type { SearchQuery } from './search-engine/search-engine.types.js';

export class SearchEngine {
  private ranking: SearchRanking;
  private ftsAvailability: SearchEngineFtsAvailability;

  constructor(repositories: RepositoryProvider) {
    requireRepositoryProvider(repositories);
    this.ranking = new SearchRanking();
    this.ftsAvailability = new SearchEngineFtsAvailability();
  }

  /**
   * 전문 검색 성능을 향상시키고 관련성 높은 결과를 빠르게 반환합니다.
   * FTS5 인덱스를 활용하여 대용량 데이터에서도 빠른 검색이 가능하도록 최적화합니다.
   */
  async search(
    db: Database.Database,
    query: SearchQuery
  ): Promise<{
    items: MemorySearchResult[];
    total_count: number;
    query_time: number;
    used_fts_query: boolean;
  }> {
    const startTime = process.hrtime.bigint();
    const {
      query: rawSearchQuery,
      filters,
      limit = 10,
      include_score_breakdown: includeScoreBreakdown,
    } = query;

    const searchQuery = toNfc(rawSearchQuery);
    const hasIdFilter = filters?.id && filters.id.length > 0;

    const statementBuilder = (preferFts: boolean) => buildSearchStatement({
      db,
      searchQuery,
      filters,
      limit,
      hasIdFilter: Boolean(hasIdFilter),
      preferFts,
      checkFTS5Availability: (database) => this.ftsAvailability.checkFTS5Availability(database),
      buildFTSQuery: buildFTSQueryImpl,
      buildReflectionNotesSearchCondition: (database, q) =>
        this.ftsAvailability.buildReflectionNotesSearchCondition(database, q),
    });

    const initialStatement = await statementBuilder(true);
    let { sql, params } = initialStatement;
    let usedFtsQuery = initialStatement.usedFtsQuery;

    mcpLogger.logServer('debug', '검색 쿼리 실행', {
      query: sql,
      params: params
    });

    let results: SearchEngineRow[];
    try {
      results = await this.executeQuery(db, sql, params, usedFtsQuery);
    } catch (error) {
      if (!usedFtsQuery) {
        throw error;
      }

      this.ftsAvailability.invalidateFts5Cache(db);
      this.ftsAvailability.logFallbackWarning('FTS5 검색 쿼리 실패, Fallback으로 재시도', {
        error: error instanceof Error ? error.message : String(error)
      });

      const fallbackStatement = await statementBuilder(false);
      ({ sql, params } = fallbackStatement);
      usedFtsQuery = fallbackStatement.usedFtsQuery;
      results = await this.executeQuery(db, sql, params, usedFtsQuery);
    }

    mcpLogger.logServer('debug', '검색 결과', {
      resultCount: results.length
    });

    // #1393, #1478: 텍스트 레인 점수는 relevance 전용이라 feedback_event 조회를 하지 않는다.
    // 하이브리드 융합 시 HybridResultRanker.fetchFeedbackScores 에서 한 번만 조회한다.
    const rankedResults = applyRankingImpl(this.ranking, results, searchQuery, {
      includeBreakdown: includeScoreBreakdown === true,
    });

    const finalResults = rankedResults.slice(0, limit);

    const endTime = process.hrtime.bigint();
    const queryTime = Number(endTime - startTime) / 1_000_000;

    return {
      items: finalResults,
      total_count: finalResults.length,
      query_time: queryTime,
      used_fts_query: usedFtsQuery,
    };
  }

  private async executeQuery(
    db: Database.Database,
    sql: string,
    params: unknown[],
    usedFtsQuery: boolean
  ): Promise<SearchEngineRow[]> {
    const startedAt = process.hrtime.bigint();
    const rows = db.prepare(sql).all(...params) as SearchEngineRow[];
    recordSearchSqlDuration(Number(process.hrtime.bigint() - startedAt) / 1_000_000, {
      usedFtsQuery,
      resultCount: rows.length,
    });
    return rows;
  }
}
