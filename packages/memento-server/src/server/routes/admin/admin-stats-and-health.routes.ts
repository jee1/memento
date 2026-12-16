/**
 * Admin: 메모리 정리, 통계(망각/성능/공고화), DB 최적화, 에러/알림 스텁
 */

import type { Request, Response, Router } from 'express';
import type Database from 'better-sqlite3';
import {
  ownerScope,
  queryMemoryCountsByTypeStats,
  queryMemoryForgettingStatsByType,
} from '@memento/core';
import type { ServerServices } from '../../bootstrap.js';
import { respondInternalError } from '../../utils/respond-internal-error.js';

function databaseUnavailable(res: Response) {
  return res.status(500).json({ error: '데이터베이스가 연결되지 않았습니다' });
}

function postMemoryCleanup(db: Database.Database | null, serverServices: ServerServices | null) {
  return async (_req: Request, res: Response) => {
    try {
      if (!db || !serverServices) {
        return databaseUnavailable(res);
      }

      const result = await serverServices.forgettingPolicyService.executeMemoryCleanup(db);

      return res.json({
        message: '메모리 정리 완료',
        deleted_count: result.softDeleted.length,
        hard_deleted_count: result.hardDeleted.length,
        remaining_candidates: result.summary.remainingCandidates,
        timestamp: new Date().toISOString()
      });
    } catch (error) {
      return respondInternalError(res, 'Memory cleanup failed', '메모리 정리 실패', error);
    }
  };
}

function getForgettingStats(db: Database.Database | null) {
  return async (_req: Request, res: Response) => {
    try {
      if (!db) {
        return databaseUnavailable(res);
      }

      const stats = queryMemoryForgettingStatsByType(db);

      return res.json({
        message: '망각 통계 조회 완료',
        stats,
        timestamp: new Date().toISOString()
      });
    } catch (error) {
      return respondInternalError(res, 'Forgetting stats retrieval failed', '망각 통계 조회 실패', error);
    }
  };
}

function getPerformanceStats(db: Database.Database | null) {
  return async (_req: Request, res: Response) => {
    try {
      if (!db) {
        return databaseUnavailable(res);
      }

      const stats = queryMemoryCountsByTypeStats(db);

      return res.json({
        message: '성능 통계 조회 완료',
        stats,
        timestamp: new Date().toISOString()
      });
    } catch (error) {
      return respondInternalError(res, 'Performance stats retrieval failed', '성능 통계 조회 실패', error);
    }
  };
}

function getConsolidationStats(db: Database.Database | null, serverServices: ServerServices | null) {
  return async (req: Request, res: Response) => {
    try {
      if (!db) {
        return databaseUnavailable(res);
      }
      const telemetry = serverServices?.telemetryService;
      if (!telemetry) {
        return res.status(503).json({ error: 'Telemetry not available' });
      }
      const rawOwner = req.query.owner_id;
      const ownerId =
        typeof rawOwner === 'string' && rawOwner.length > 0 ? rawOwner : null;
      const consolidation_quality = telemetry.getConsolidationQuality('7d', ownerScope(ownerId));
      return res.json({
        message: 'Consolidation stats',
        consolidation_quality,
        pipeline_error_summary: { count: consolidation_quality.pipeline_error_count },
        timestamp: new Date().toISOString()
      });
    } catch (error) {
      return respondInternalError(res, 'Consolidation stats retrieval failed', '공고화 통계 조회 실패', error);
    }
  };
}

function postDatabaseOptimize(db: Database.Database | null) {
  return async (_req: Request, res: Response) => {
    try {
      if (!db) {
        return databaseUnavailable(res);
      }

      await db.prepare('VACUUM').run();
      await db.prepare('ANALYZE').run();

      return res.json({
        message: '데이터베이스 최적화 완료',
        timestamp: new Date().toISOString()
      });
    } catch (error) {
      return respondInternalError(res, 'Database optimization failed', '데이터베이스 최적화 실패', error);
    }
  };
}

function getErrorStats() {
  return async (_req: Request, res: Response) => {
    try {
      res.json({
        message: '에러 통계 조회 완료',
        stats: {
          total_errors: 0,
          recent_errors: [],
          error_types: {}
        },
        timestamp: new Date().toISOString()
      });
    } catch (error) {
      respondInternalError(res, 'Error stats retrieval failed', '에러 통계 조회 실패', error);
    }
  };
}

function postErrorResolve() {
  return async (req: Request, res: Response) => {
    try {
      const { errorId, resolvedBy, reason } = req.body;
      res.json({
        message: '에러 해결 완료',
        errorId,
        resolvedBy,
        reason,
        timestamp: new Date().toISOString()
      });
    } catch (error) {
      respondInternalError(res, 'Error resolution failed', '에러 해결 실패', error);
    }
  };
}

function getPerformanceAlerts() {
  return async (_req: Request, res: Response) => {
    try {
      res.json({
        message: '성능 알림 조회 완료',
        alerts: [],
        timestamp: new Date().toISOString()
      });
    } catch (error) {
      respondInternalError(res, 'Performance alerts retrieval failed', '성능 알림 조회 실패', error);
    }
  };
}

export function registerAdminStatsAndHealthRoutes(
  router: Router,
  db: Database.Database | null,
  serverServices: ServerServices | null
): void {
  router.post('/memory/cleanup', postMemoryCleanup(db, serverServices));
  router.get('/stats/forgetting', getForgettingStats(db));
  router.get('/stats/performance', getPerformanceStats(db));
  router.get('/stats/consolidation', getConsolidationStats(db, serverServices));
  router.post('/database/optimize', postDatabaseOptimize(db));
  router.get('/stats/errors', getErrorStats());
  router.post('/errors/resolve', postErrorResolve());
  router.get('/alerts/performance', getPerformanceAlerts());
}
