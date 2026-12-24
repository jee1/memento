/**
 * Performance alert detection, lifecycle, and statistics
 */

import { PERF_ALERT_REARM_MS_DEFAULT, resolveValidatedNumber } from '../../../shared/config/environment.js';
import { DAY_MS } from '../../../shared/utils/date.js';
import { logger } from '../../../shared/utils/logger.js';
import { alertNotificationService } from '../../../shared/services/alert-notification-service.js';
import { getMemoryPressureDenominatorBytes, memoryRatioToPercent } from './memory-pressure-utils.js';
import type { AlertThresholds, PerformanceAlert, PerformanceMetrics } from './performance-monitor-types.js';

interface CheckAlertsDeps {
  memoryDenominator: number;
  formatBytes: (bytes: number) => string;
  onCritical: (alert: PerformanceAlert, metrics: PerformanceMetrics) => Promise<void>;
}

interface AlertRule {
  type: PerformanceAlert['type'];
  metric: string;
  read: (metrics: PerformanceMetrics) => number;
  threshold: (thresholds: AlertThresholds) => number;
  isCritical: (value: number, threshold: number) => boolean;
  message: (value: number, threshold: number, metrics: PerformanceMetrics, deps: CheckAlertsDeps) => string;
  context: (metrics: PerformanceMetrics, deps: CheckAlertsDeps) => Record<string, unknown>;
  /**
   * query 전용. 카운터(queryConsecutiveOkCount)와 창 크기(queryResolveWindow)가 하나뿐이다.
   * true 면 그 횟수만큼 연속 정상이어야 해제하고, 없으면 정상 1회에 해제한다.
   */
  sustainedResolve?: boolean;
}

/** 검사하고 알림을 내는 순서대로 둔다. */
const ALERT_RULES: readonly AlertRule[] = [
  {
    type: 'memory',
    metric: 'memory_usage_percent',
    read: metrics => metrics.memory.usagePercent,
    threshold: thresholds => thresholds.memoryUsagePercent,
    isCritical: value => value > 90,
    message: (value, _threshold, _metrics, { memoryDenominator, formatBytes }) =>
      `High memory usage: ${value.toFixed(1)}% anon RSS (${formatBytes((value / 100) * memoryDenominator)} / ${formatBytes(memoryDenominator)})`,
    context: (metrics, { memoryDenominator }) => ({
      component: 'process',
      operation: 'rss-sample',
      rssBytes: metrics.memory.rss,
      denominatorBytes: memoryDenominator
    })
  },
  {
    // DB 크기는 VACUUM 같은 명시적 외부 작업 뒤에만 줄어든다. 실제로 줄었으면 바로 해제해도 안전하다.
    type: 'database',
    metric: 'database_size_mb',
    read: metrics => metrics.database.size / (1024 * 1024),
    threshold: thresholds => thresholds.databaseSizeMB,
    isCritical: (value, threshold) => value > threshold * 1.5,
    message: (value, _threshold, metrics) =>
      `Large database size: ${value.toFixed(1)}MB (${metrics.database.memoryCount} memories)`,
    context: metrics => ({
      component: 'database',
      operation: 'size-sample',
      memoryCount: metrics.database.memoryCount
    })
  },
  {
    type: 'query',
    metric: 'query_time_ms',
    read: metrics => metrics.database.queryTime,
    threshold: thresholds => thresholds.queryTimeMs,
    isCritical: (value, threshold) => value > threshold * 2,
    message: (value, threshold) => `Slow query detected: ${value}ms (threshold: ${threshold}ms)`,
    context: () => ({ component: 'database', operation: 'query' }),
    // 순간 스파이크가 정상이라 일시적 회복으로는 해제하지 않는다.
    sustainedResolve: true
  },
  {
    type: 'cpu',
    metric: 'cpu_usage_percent',
    read: metrics => metrics.cpu.percent,
    threshold: thresholds => thresholds.cpuUsagePercent,
    isCritical: value => value > 90,
    message: value => `High CPU usage: ${value.toFixed(1)}%`,
    context: metrics => ({
      component: 'process',
      operation: 'cpu-sample',
      userMicros: metrics.cpu.user,
      systemMicros: metrics.cpu.system
    })
  }
];

export class PerformanceAlertManager {
  thresholds: AlertThresholds;
  private alerts: Map<string, PerformanceAlert> = new Map();
  private lastResolvedAtByType: Map<PerformanceAlert['type'], number> = new Map();
  queryConsecutiveOkCount: number = 0;

  constructor(thresholds?: Partial<AlertThresholds>) {
    this.thresholds = {
      memoryUsagePercent: resolveValidatedNumber('PERF_MEMORY_WARN_PERCENT', 85, n => n >= 1 && n <= 100, '범위 1-100'),
      cpuUsagePercent: resolveValidatedNumber('PERF_CPU_WARN_PERCENT', 75, n => n >= 1 && n <= 100, '범위 1-100'),
      databaseSizeMB: resolveValidatedNumber('PERF_DATABASE_WARN_MB', 500, n => n >= 1 && n <= 1_000_000, '범위 1-1000000'),
      queryTimeMs: 1000,
      queryResolveWindow: 3,
      alertRearmMs: resolveValidatedNumber(
        'PERF_ALERT_REARM_MS',
        PERF_ALERT_REARM_MS_DEFAULT,
        n => n >= 0 && n <= 7 * DAY_MS,
        '범위 0-604800000'
      ),
      ...thresholds
    };
  }

  private isWithinRearmCooldown(type: PerformanceAlert['type']): boolean {
    const rearmMs = this.thresholds.alertRearmMs;
    if (rearmMs <= 0) return false;
    const lastResolved = this.lastResolvedAtByType.get(type);
    if (lastResolved === undefined) return false;
    return Date.now() - lastResolved < rearmMs;
  }

  private findUnresolved(type: PerformanceAlert['type']): PerformanceAlert | undefined {
    return Array.from(this.alerts.values()).find(alert => alert.type === type && !alert.resolved);
  }

  /** 조건이 풀리면 시스템이 자동 해제한다. resolveAlert()는 같은 ID의 전달 기록도 acknowledge 한다. */
  private resolveRecovered(rule: AlertRule): void {
    const existing = this.findUnresolved(rule.type);
    if (!existing) return;
    if (!rule.sustainedResolve) {
      this.resolveAlert(existing.id);
      return;
    }
    this.queryConsecutiveOkCount++;
    if (this.queryConsecutiveOkCount >= this.thresholds.queryResolveWindow) {
      this.resolveAlert(existing.id);
      this.queryConsecutiveOkCount = 0;
    }
  }

  /**
   * 알림 검사
   */
  async checkAlerts(metrics: PerformanceMetrics, deps: CheckAlertsDeps): Promise<void> {
    const alerts: PerformanceAlert[] = [];
    const now = new Date();

    for (const rule of ALERT_RULES) {
      const value = rule.read(metrics);
      const threshold = rule.threshold(this.thresholds);
      // else 로 묶지 않는다. 값이 NaN 이면 해제도 생성도 하지 않는다.
      if (value <= threshold) this.resolveRecovered(rule);
      if (value > threshold) {
        if (rule.sustainedResolve) this.queryConsecutiveOkCount = 0;
        // 같은 타입의 활성 알림이 있거나 재무장 대기 중이면 만들지 않는다.
        if (this.findUnresolved(rule.type) || this.isWithinRearmCooldown(rule.type)) continue;
        alerts.push({
          id: `${rule.type}-${now.getTime()}`,
          type: rule.type,
          severity: rule.isCritical(value, threshold) ? 'critical' : 'warning',
          message: rule.message(value, threshold, metrics, deps),
          value,
          threshold,
          metric: rule.metric,
          context: rule.context(metrics, deps),
          timestamp: now,
          resolved: false
        });
      }
    }

    // 알림 저장 및 로깅 (warning→info: log-issue-monitor 승격 노이즈 방지)
    for (const alert of alerts) {
      this.alerts.set(alert.id, alert);
      const logFn = alert.severity === 'critical' ? logger.warn : logger.info;
      logFn('Performance alert generated', {
        type: alert.type,
        severity: alert.severity,
        value: alert.value,
        threshold: alert.threshold
      });
      alertNotificationService.emitAlert({
        id: alert.id,
        source: 'performance',
        severity: alert.severity,
        message: alert.message,
        metadata: {
          type: alert.type,
          value: alert.value,
          threshold: alert.threshold
        }
      });

      // 심각한 알림의 경우 추가 처리
      if (alert.severity === 'critical') {
        await this.handleCriticalAlert(alert, metrics, deps.onCritical);
      }
    }
  }

  /**
   * 심각한 알림 처리
   */
  private async handleCriticalAlert(
    alert: PerformanceAlert,
    metrics: PerformanceMetrics,
    onCritical: (alert: PerformanceAlert, metrics: PerformanceMetrics) => Promise<void>
  ): Promise<void> {
    const denom = getMemoryPressureDenominatorBytes();
    logger.warn('Critical performance alert handling', {
      alert,
      metrics: {
        memoryUsage: alert.type === 'memory'
          ? alert.value
          : memoryRatioToPercent(metrics.memory.rss, denom),
        dbSize: metrics.database.size / (1024 * 1024),
        queryTime: metrics.database.queryTime
      }
    });

    // 메모리 정리 시도
    if (alert.type === 'memory' && global.gc) {
      logger.warn('Triggering garbage collection due to high memory usage');
      global.gc();
    }

    await onCritical(alert, metrics);

    // 쿼리 최적화 시도
    if (alert.type === 'query') {
      logger.warn('Query optimization recommended due to slow queries');
      // 여기에 쿼리 최적화 로직 추가 가능
    }
  }

  /**
   * 알림 해결
   */
  resolveAlert(alertId: string, resolvedBy: string = 'system', resolution?: string): boolean {
    const alert = this.alerts.get(alertId);
    if (alert) {
      alert.resolved = true;
      alert.resolvedAt = new Date();
      alert.resolvedBy = resolvedBy;
      alert.resolution = resolution;
      this.lastResolvedAtByType.set(alert.type, Date.now());
      logger.info('Performance alert resolved', { alertId });
      alertNotificationService.acknowledgeAlert(alertId);
      return true;
    }
    return false;
  }

  getAlerts(): PerformanceAlert[] {
    return Array.from(this.alerts.values());
  }

  getActiveAlerts(): PerformanceAlert[] {
    return Array.from(this.alerts.values()).filter(alert => !alert.resolved);
  }

  getAllAlerts(): PerformanceAlert[] {
    return Array.from(this.alerts.values());
  }

  clearAlerts(): void {
    for (const id of this.alerts.keys()) {
      alertNotificationService.removeAlert(id);
    }
    this.alerts.clear();
    this.lastResolvedAtByType.clear();
    this.queryConsecutiveOkCount = 0;
  }

  importAlerts(alerts: PerformanceAlert[]): void {
    this.clearAlerts();
    alerts.forEach(alert => {
      this.alerts.set(alert.id, {
        ...alert,
        timestamp: new Date(alert.timestamp),
        resolvedAt: alert.resolvedAt ? new Date(alert.resolvedAt) : undefined
      });
    });
  }

  updateThresholds(newThresholds: Partial<AlertThresholds>): void {
    this.thresholds = { ...this.thresholds, ...newThresholds };
    logger.info('Performance thresholds updated', { ...this.thresholds });
  }

  /**
   * 알림 통계 조회
   */
  getAlertStats(): {
    total: number;
    active: number;
    resolved: number;
    byType: Record<string, number>;
    bySeverity: Record<string, number>;
    recent: PerformanceAlert[];
  } {
    const allAlerts = Array.from(this.alerts.values());
    const activeAlerts = allAlerts.filter(alert => !alert.resolved);
    const resolvedAlerts = allAlerts.filter(alert => alert.resolved);

    const byType = allAlerts.reduce((acc, alert) => {
      acc[alert.type] = (acc[alert.type] || 0) + 1;
      return acc;
    }, {} as Record<string, number>);

    const bySeverity = allAlerts.reduce((acc, alert) => {
      acc[alert.severity] = (acc[alert.severity] || 0) + 1;
      return acc;
    }, {} as Record<string, number>);

    const recent = allAlerts
      .sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime())
      .slice(0, 10);

    return {
      total: allAlerts.length,
      active: activeAlerts.length,
      resolved: resolvedAlerts.length,
      byType,
      bySeverity,
      recent
    };
  }

  /**
   * 알림 정리 (오래된 해결된 알림 제거)
   */
  cleanupOldAlerts(maxAgeHours: number = 24): void {
    const cutoffTime = new Date(Date.now() - maxAgeHours * 60 * 60 * 1000);
    let removedCount = 0;

    for (const [id, alert] of this.alerts) {
      if (alert.resolved && alert.timestamp < cutoffTime) {
        this.alerts.delete(id);
        alertNotificationService.removeAlert(id);
        removedCount++;
      }
    }

    if (removedCount > 0) {
      logger.info('Old alerts cleaned', { removedCount });
    }
  }
}
