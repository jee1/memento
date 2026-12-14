import type { TelemetryPeriod } from '../types/telemetry.types.js';
import { DAY_MS } from '../../../shared/utils/date.js';
import type { CallerMemoryScope } from '../../../shared/utils/owned-ids.js';

/** 범위 조건이 쓰는 이름 붙은 인자. 범위에 없는 칸은 싣지 않는다. */
export function scopeParams(scope: CallerMemoryScope): Record<string, string> {
  return {
    ...(scope.owner_id !== undefined ? { scope_owner: scope.owner_id } : {}),
    ...(scope.project_id !== undefined ? { scope_project: scope.project_id } : {}),
  };
}

/** memory_item 행을 호출 범위의 owner, project 로 거른다. `alias` 는 `m.` 처럼 점까지 넘긴다. */
export function memoryScopeSql(scope: CallerMemoryScope, alias = ''): string {
  return (scope.owner_id !== undefined ? ` AND ${alias}owner_id IS @scope_owner` : '')
    + (scope.project_id !== undefined ? ` AND ${alias}project_id IS @scope_project` : '');
}

/** 이벤트 행은 owner 만 있고 project 가 없어, project 로 묶인 범위에서는 아무 행도 고르지 않는다. */
export function eventScopeSql(scope: CallerMemoryScope, column = 'owner_id'): string {
  if (scope.project_id !== undefined) return ' AND 0';
  return scope.owner_id !== undefined ? ` AND ${column} = @scope_owner` : '';
}

export function periodCutoffIso(period: TelemetryPeriod): string {
  const d = new Date();
  if (period === '24h') {
    d.setTime(d.getTime() - DAY_MS);
  } else if (period === '7d') {
    d.setTime(d.getTime() - 7 * DAY_MS);
  } else {
    d.setTime(d.getTime() - 30 * DAY_MS);
  }
  return d.toISOString();
}

export function rolling24hCutoffIso(): string {
  const d = new Date();
  d.setTime(d.getTime() - DAY_MS);
  return d.toISOString();
}

/** p95 from sorted ascending latencies (1-based rank) */
export function percentile95Sorted(sorted: number[]): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.ceil(sorted.length * 0.95) - 1;
  return sorted[Math.max(0, idx)]!;
}
