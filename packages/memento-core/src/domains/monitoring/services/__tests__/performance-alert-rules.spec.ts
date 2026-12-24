import { describe, expect, it } from 'vitest';
import { PerformanceAlertManager } from '../performance-alert-manager.js';
import type { PerformanceMetrics } from '../performance-monitor-types.js';

const MB = 1024 * 1024;
const NORMAL = { mem: 50, db: 10, query: 10, cpu: 10 };

async function alertFor(sample: Partial<typeof NORMAL>) {
  const { mem, db, query, cpu } = { ...NORMAL, ...sample };
  const manager = new PerformanceAlertManager({
    memoryUsagePercent: 85,
    databaseSizeMB: 100,
    queryTimeMs: 1000,
    cpuUsagePercent: 75
  });
  const metrics = {
    memory: { usagePercent: mem, rss: 7 },
    database: { size: db * MB, memoryCount: 3, queryTime: query },
    cpu: { percent: cpu, user: 11, system: 22 }
  } as PerformanceMetrics;
  await manager.checkAlerts(metrics, {
    memoryDenominator: 200,
    formatBytes: bytes => `${bytes}B`,
    onCritical: async () => {}
  });
  return manager.getAlerts()[0];
}

describe('알림 규칙별 값', () => {
  it.each([
    [
      { mem: 90 }, { mem: 90.5 }, 'memory_usage_percent', 'High memory usage: 90.5% anon RSS (181B / 200B)',
      { component: 'process', operation: 'rss-sample', rssBytes: 7, denominatorBytes: 200 }
    ],
    [
      { db: 150 }, { db: 151 }, 'database_size_mb', 'Large database size: 151.0MB (3 memories)',
      { component: 'database', operation: 'size-sample', memoryCount: 3 }
    ],
    [
      { query: 2000 }, { query: 2001 }, 'query_time_ms', 'Slow query detected: 2001ms (threshold: 1000ms)',
      { component: 'database', operation: 'query' }
    ],
    [
      { cpu: 90 }, { cpu: 90.5 }, 'cpu_usage_percent', 'High CPU usage: 90.5%',
      { component: 'process', operation: 'cpu-sample', userMicros: 11, systemMicros: 22 }
    ]
  ])('%o 는 warning, %o 부터 critical', async (atLimit, over, metric, message, context) => {
    expect((await alertFor(atLimit))?.severity).toBe('warning');
    expect(await alertFor(over)).toMatchObject({ severity: 'critical', metric, message, context });
  });
});
