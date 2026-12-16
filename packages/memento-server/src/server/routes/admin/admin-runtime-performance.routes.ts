/**
 * Admin: 런타임 성능 모니터(지표·알림·요약·해결)
 */

import type { Router } from 'express';
import { getPerformanceMonitor } from '@memento/core';
import { respondInternalError } from '../../utils/respond-internal-error.js';

export function registerAdminRuntimePerformanceRoutes(router: Router): void {
  router.get('/performance/metrics', async (_req, res) => {
    try {
      const monitor = getPerformanceMonitor();
      const metrics = await monitor.collectMetrics();

      res.json({
        message: '성능 지표 수집 완료',
        metrics,
        timestamp: new Date().toISOString()
      });
    } catch (error) {
      respondInternalError(res, 'Performance metrics collection failed', '성능 지표 수집 실패', error);
    }
  });

  router.get('/performance/alerts', async (_req, res) => {
    try {
      const monitor = getPerformanceMonitor();
      const alerts = monitor.getActiveAlerts();

      res.json({
        message: '성능 알림 조회 완료',
        alerts,
        count: alerts.length,
        timestamp: new Date().toISOString()
      });
    } catch (error) {
      respondInternalError(res, 'Performance alerts retrieval failed', '성능 알림 조회 실패', error);
    }
  });

  router.get('/performance/summary', async (_req, res) => {
    try {
      const monitor = getPerformanceMonitor();
      const summary = monitor.getPerformanceSummary();

      res.json({
        message: '성능 요약 조회 완료',
        summary,
        timestamp: new Date().toISOString()
      });
    } catch (error) {
      respondInternalError(res, 'Performance summary retrieval failed', '성능 요약 조회 실패', error);
    }
  });

  router.post('/performance/alerts/:alertId/resolve', async (req, res) => {
    try {
      const { alertId } = req.params;
      const monitor = getPerformanceMonitor();
      const resolved = monitor.resolveAlert(alertId);

      if (resolved) {
        res.json({
          message: '알림 해결 완료',
          alertId,
          timestamp: new Date().toISOString()
        });
      } else {
        res.status(404).json({
          error: '알림을 찾을 수 없습니다',
          alertId
        });
      }
    } catch (error) {
      respondInternalError(res, 'Performance alert resolution failed', '알림 해결 실패', error, { alertId: req.params.alertId });
    }
  });
}
