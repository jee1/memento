import { afterEach, describe, expect, it, vi } from 'vitest';
import { mcpLogger } from '../../../../shared/utils/mcp-logger.js';
import { getSlowSearchStats, recordSearchSqlDuration, SLOW_SEARCH_SQL_MS } from './slow-search-monitor.js';

describe('느린 텍스트 검색 SQL 경고 (#1971)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('기준 미만은 세지 않고 경고도 남기지 않는다', () => {
    const warn = vi.spyOn(mcpLogger, 'logServer');
    const before = getSlowSearchStats().count;

    recordSearchSqlDuration(SLOW_SEARCH_SQL_MS - 1, { usedFtsQuery: true, resultCount: 3 });

    expect(getSlowSearchStats().count).toBe(before);
    expect(warn).not.toHaveBeenCalled();
  });

  it('기준을 넘으면 세고 소요와 함께 경고를 남긴다. /health 로 나가는 값에 시각은 없다', () => {
    const warn = vi.spyOn(mcpLogger, 'logServer');
    const before = getSlowSearchStats().count;

    recordSearchSqlDuration(6053.4, { usedFtsQuery: true, resultCount: 30 });

    const after = getSlowSearchStats();
    expect(after.count).toBe(before + 1);
    expect(after.last_ms).toBe(6053);
    expect(after).not.toHaveProperty('last_at');
    expect(warn).toHaveBeenCalledWith('warn', '느린 텍스트 검색 SQL', expect.objectContaining({ duration_ms: 6053 }));
  });
});
