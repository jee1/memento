/**
 * FTS5 가용성 및 Fallback
 */

import type Database from 'better-sqlite3';
import { mcpLogger } from '../../../../shared/utils/mcp-logger.js';

export class SearchEngineFtsAvailability {
  private cachedFts5Availability = new WeakSet<Database.Database>();

  logFallbackWarning(message: string, data?: Record<string, unknown>): void {
    mcpLogger.logServer('warn', message, data);
  }

  invalidateFts5Cache(db: Database.Database): void {
    this.cachedFts5Availability.delete(db);
  }

  async checkFTS5Availability(db: Database.Database): Promise<boolean> {
    if (this.cachedFts5Availability.has(db)) {
      return true;
    }

    try {
      const result = db.prepare(`
        SELECT name FROM sqlite_master 
        WHERE type='table' AND name='memory_item_fts'
      `).get();

      if (!result) {
        this.logFallbackWarning('FTS5 테이블이 존재하지 않음, 기본 검색으로 전환');
        return false;
      }

      const row = db.prepare('SELECT COUNT(*) as count FROM memory_item_fts').get() as { count: number } | undefined;
      const hasData = row != null && Number(row.count) > 0;

      if (!hasData) {
        this.logFallbackWarning('FTS5 테이블에 데이터가 없음, 기본 검색으로 전환');
        return false;
      }

      try {
        db.prepare('SELECT * FROM memory_item_fts LIMIT 1').get();
        mcpLogger.logServer('info', 'FTS5 사용 가능');
        this.cachedFts5Availability.add(db);
        return true;
      } catch (ftsError) {
        this.logFallbackWarning('FTS5 쿼리 실패, 기본 검색으로 전환', {
          error: ftsError instanceof Error ? ftsError.message : String(ftsError)
        });
        return false;
      }
    } catch (error) {
      this.logFallbackWarning('FTS5 사용 불가능, 기본 검색으로 전환', {
        error: error instanceof Error ? error.message : String(error)
      });
      return false;
    }
  }
}
