import { mcpLogger } from '../../../../shared/utils/mcp-logger.js';

/** 텍스트 검색 SQL 한 번이 이 시간을 넘으면 느린 검색으로 센다 (#1971). 평소는 수 ms 다. */
export const SLOW_SEARCH_SQL_MS = 1000;

export interface SlowSearchStats {
  count: number;
  last_ms: number | null;
  last_at: string | null;
}

let stats: SlowSearchStats = { count: 0, last_ms: null, last_at: null };

/** 질의 글은 남기지 않는다. 기억 내용이 로그로 새지 않게 쓰임새와 건수만 적는다. */
export function recordSearchSqlDuration(ms: number, context: { usedFtsQuery: boolean; resultCount: number }): void {
  if (ms < SLOW_SEARCH_SQL_MS) return;
  stats = { count: stats.count + 1, last_ms: Math.round(ms), last_at: new Date().toISOString() };
  mcpLogger.logServer('warn', '느린 텍스트 검색 SQL', {
    duration_ms: Math.round(ms),
    threshold_ms: SLOW_SEARCH_SQL_MS,
    used_fts_query: context.usedFtsQuery,
    result_count: context.resultCount,
    slow_search_count: stats.count,
  });
}

export function getSlowSearchStats(): SlowSearchStats {
  return { ...stats };
}
