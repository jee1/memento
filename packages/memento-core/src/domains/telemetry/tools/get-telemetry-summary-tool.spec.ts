/**
 * GetTelemetrySummaryTool 테스트 — immutable baseline spec:
 * https://github.com/jee1/memento/blob/44ad88e2583b6486a30ca362729c68ebdeb45702/specs/007-telemetry-cli-mcp/spec.md
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { GetTelemetrySummaryTool } from './get-telemetry-summary-tool.js';
import { PerformanceMonitor } from '../../monitoring/services/performance-monitor.js';
import { executePerformanceAlerts } from '../../monitoring/tools/performance-alerts.js';
import type { ToolContext } from '../../../tools/types.js';
import { TelemetryService } from '../services/telemetry-service.js';
import { TelemetryRepository } from '../repositories/telemetry-repository.js';
import { countActiveMemoryItems } from '../../memory/index.js';
import { checkRejectionGateDrift, recordRejectionGateDriftVerdict } from '../gate-drift/index.js';
import { createGateDriftDb } from '../gate-drift/__tests__/gate-drift-test-support.js';
import type { RejectionGateDriftSummary } from '../gate-drift/types.js';
import type {
  SearchQualityResult,
  MemoryQualityResult,
  ConsolidationQualityResult,
  FeedbackQualityResult
} from '../repositories/telemetry-repository.js';

function makeSearchQuality(overrides: Partial<SearchQualityResult> = {}): SearchQualityResult {
  return {
    period: '24h',
    owner_id: null,
    search_count: 42,
    avg_latency_ms: 123.4,
    p95_latency_ms: 456.7,
    empty_retrieval_rate: 0.125,
    avg_candidate_count: 8.3,
    top_k_selected_rate: 0.87,
    text_candidate_count: 100,
    vector_candidate_count: 120,
    union_candidate_count: 140,
    reranked_count: 90,
    selected_count: 70,
    ranking_versions: ['ranking-sha256:abc123def456'],
    rejection_rate: 0.2,
    rejection_decided_count: 10,
    fail_open_count: 1,
    timestamp: '2026-03-29T10:00:00.000Z',
    ...overrides,
  };
}

function makeMemoryQuality(overrides: Partial<MemoryQualityResult> = {}): MemoryQualityResult {
  return {
    owner_id: null,
    total_memories: 523,
    type_distribution: { episodic: 210, semantic: 180, procedural: 133 },
    duplicate_write_rate_24h: 0.021,
    relation_coverage_ratio: 0.782,
    orphan_memory_ratio: 0.053,
    timestamp: '2026-03-29T10:00:00.000Z',
    ...overrides,
  };
}

function makeFeedbackQuality(
  overrides: Partial<FeedbackQualityResult> = {}
): FeedbackQualityResult {
  return {
    period: '24h',
    owner_id: null,
    helpful_rate: 0.75,
    positive_count: 3,
    negative_count: 1,
    feedback_with_ranking_context_count: 2,
    recall_count: 40,
    recall_without_feedback_rate: 0.9,
    timestamp: '2026-03-29T10:00:00.000Z',
    ...overrides,
  };
}

function makeConsolidationQuality(
  overrides: Partial<ConsolidationQualityResult> = {}
): ConsolidationQualityResult {
  return {
    episodic_consolidation_rate: null,
    cluster_processing_efficiency: null,
    recent_semantic_count_7d: 0,
    pipeline_error_count: 0,
    timestamp: '2026-03-29T10:00:00.000Z',
    ...overrides,
  };
}

function makeContext(
  overrides: Partial<{
    ownerId: string | null;
    searchQuality: SearchQualityResult;
    memoryQuality: MemoryQualityResult;
    getSearchQualityImpl: (...args: unknown[]) => SearchQualityResult;
    getMemoryQualityImpl: (...args: unknown[]) => MemoryQualityResult;
    getConsolidationQualityImpl: (...args: unknown[]) => ConsolidationQualityResult;
    getFeedbackQualityImpl: (...args: unknown[]) => FeedbackQualityResult;
    rejectionGateDrift: RejectionGateDriftSummary;
  }> = {}
): ToolContext {
  const {
    ownerId = null,
    searchQuality = makeSearchQuality(),
    memoryQuality = makeMemoryQuality(),
    getSearchQualityImpl,
    getMemoryQualityImpl,
    getConsolidationQualityImpl,
    getFeedbackQualityImpl,
    rejectionGateDrift = { latest_verdict: null, active_baseline: null },
  } = overrides;

  const mockTelemetryService = {
    getContext: vi.fn().mockReturnValue(ownerId !== null ? { ownerId, requestId: 'r1' } : undefined),
    getSearchQuality: getSearchQualityImpl
      ? vi.fn().mockImplementation(getSearchQualityImpl)
      : vi.fn().mockReturnValue(searchQuality),
    getMemoryQuality: getMemoryQualityImpl
      ? vi.fn().mockImplementation(getMemoryQualityImpl)
      : vi.fn().mockReturnValue(memoryQuality),
    getConsolidationQuality: getConsolidationQualityImpl
      ? vi.fn().mockImplementation(getConsolidationQualityImpl)
      : vi.fn().mockReturnValue(makeConsolidationQuality()),
    getRejectionGateDrift: vi.fn().mockReturnValue(rejectionGateDrift),
    getFeedbackQuality: getFeedbackQualityImpl
      ? vi.fn().mockImplementation(getFeedbackQualityImpl)
      : vi.fn().mockReturnValue(makeFeedbackQuality()),
  } as unknown as TelemetryService;

  return {
    db: {} as any,
    services: {
      telemetryService: mockTelemetryService,
    },
  };
}

describe('GetTelemetrySummaryTool', () => {
  let tool: GetTelemetrySummaryTool;

  beforeEach(() => {
    tool = new GetTelemetrySummaryTool();
  });

  it('1) period 미지정 시 기본값 24h 사용', async () => {
    const context = makeContext();
    const result = await tool.handle({}, context);
    const data = JSON.parse(result.content[0].text);
    expect(data.period).toBe('24h');
    expect(context.services.telemetryService!.getSearchQuality).toHaveBeenCalledWith('24h', {});
  });

  it('2) ALS context의 ownerId로 필터링된 데이터 반환', async () => {
    const context = makeContext({ ownerId: 'agent-123' });
    const result = await tool.handle({ period: '7d' }, context);
    const data = JSON.parse(result.content[0].text);
    expect(data.owner_id).toBe('agent-123');
    expect(context.services.telemetryService!.getSearchQuality).toHaveBeenCalledWith('7d', { owner_id: 'agent-123' });
    expect(context.services.telemetryService!.getMemoryQuality).toHaveBeenCalledWith('7d', { owner_id: 'agent-123' });
    expect(context.services.telemetryService!.getConsolidationQuality).toHaveBeenCalledWith('7d', { owner_id: 'agent-123' });
  });

  it('3) 잘못된 period → createErrorResult() 반환', async () => {
    const context = makeContext();
    const result = await tool.handle({ period: '1y' }, context);
    const data = JSON.parse(result.content[0].text);
    expect(data.error).toBeDefined();
    expect(data.error).toContain('Invalid period');
    // 에러 시 telemetry 호출 없음
    expect(context.services.telemetryService!.getSearchQuality).not.toHaveBeenCalled();
  });

  it('4) search_count 등 모든 필드가 null인 SearchQualityResult → null 필드 포함 응답', async () => {
    const nullSearch = makeSearchQuality({
      search_count: null,
      avg_latency_ms: null,
      p95_latency_ms: null,
      empty_retrieval_rate: null,
      avg_candidate_count: null,
      top_k_selected_rate: null,
      rejection_rate: null,
      rejection_decided_count: 0,
      fail_open_count: 0,
    });
    const nullMemory = makeMemoryQuality({
      total_memories: null,
      type_distribution: null,
      duplicate_write_rate_24h: null,
      relation_coverage_ratio: null,
      orphan_memory_ratio: null,
    });
    const context = makeContext({ searchQuality: nullSearch, memoryQuality: nullMemory });
    const result = await tool.handle({}, context);
    const data = JSON.parse(result.content[0].text);
    expect(data.search_quality.search_count).toBeNull();
    expect(data.search_quality.avg_latency_ms).toBeNull();
    expect(data.search_quality.rejection_rate).toBeNull();
    expect(data.search_quality.rejection_decided_count).toBe(0);
    expect(data.search_quality.fail_open_count).toBe(0);
    expect(data.memory_quality.total_memories).toBeNull();
    expect(data.memory_quality.type_distribution).toBeNull();
  });

  it('5) telemetry_events 테이블 없을 때 → createErrorResult() 반환', async () => {
    const context = makeContext({
      getSearchQualityImpl: () => {
        throw new Error('no such table: telemetry_events');
      },
    });
    const result = await tool.handle({}, context);
    const data = JSON.parse(result.content[0].text);
    expect(data.error).toBeDefined();
    expect(data.error).toContain('telemetry_events');
  });

  it('6) feedback_quality 필드를 포함한다', async () => {
    const context = makeContext({
      getFeedbackQualityImpl: () =>
        makeFeedbackQuality({
          helpful_rate: 0.5,
          positive_count: 1,
          negative_count: 1,
          feedback_with_ranking_context_count: 0,
          recall_count: 20,
          recall_without_feedback_rate: 0.9,
        }),
    });
    const result = await tool.handle({ period: '30d' }, context);
    const data = JSON.parse(result.content[0].text);
    expect(data.feedback_quality).toEqual({
      helpful_rate: 0.5,
      positive_count: 1,
      negative_count: 1,
      feedback_with_ranking_context_count: 0,
      recall_count: 20,
      recall_without_feedback_rate: 0.9,
    });
    expect(context.services.telemetryService!.getFeedbackQuality).toHaveBeenCalledWith('30d', {});
  });

  it('7) recall은 있지만 feedback이 전혀 없으면 recall_without_feedback_rate=1을 그대로 노출한다', async () => {
    const context = makeContext({
      getFeedbackQualityImpl: () =>
        makeFeedbackQuality({
          helpful_rate: null,
          positive_count: 0,
          negative_count: 0,
          feedback_with_ranking_context_count: 0,
          recall_count: 12,
          recall_without_feedback_rate: 1,
        }),
    });
    const result = await tool.handle({}, context);
    const data = JSON.parse(result.content[0].text);
    expect(data.feedback_quality.recall_count).toBe(12);
    expect(data.feedback_quality.recall_without_feedback_rate).toBe(1);
  });

  it('8) monitor가 생성한 알림을 ToolContext 텔레메트리 요약에서 노출한다', async () => {
    const performanceMonitor = new PerformanceMonitor({
      memoryUsagePercent: 0,
      cpuUsagePercent: 100,
      databaseSizeMB: Number.MAX_SAFE_INTEGER,
    });
    await performanceMonitor.collectMetrics();
    const [alert] = performanceMonitor.getActiveAlerts();
    const context = makeContext();
    context.services.performanceMonitor = performanceMonitor;

    const result = await tool.handle({}, context);
    const data = JSON.parse(result.content[0].text);

    expect(data.performance_alerts.active).toBe(1);
    expect(data.performance_alerts.recent[0].id).toBe(alert.id);

    const listResult = await executePerformanceAlerts({ action: 'list' }, context);
    expect(listResult).toMatchObject({
      success: true,
      activeAlerts: [{
        id: alert.id,
        level: alert.severity,
        type: 'memory_usage',
        metric: 'memory_usage_percent',
        context: expect.objectContaining({ component: 'process', operation: 'rss-sample' }),
      }],
    });
  });

  it('13) 묶인 호출은 묶인 범위로만 세고 서버 전체 알림과 게이트 기준을 싣지 않는다', async () => {
    const getAlertStats = vi.fn().mockReturnValue({ total: 1, active: 1, resolved: 0, byType: {}, bySeverity: {}, recent: [] });
    const withAlerts = (context: ToolContext, bound: Partial<ToolContext>): ToolContext => ({
      ...context,
      ...bound,
      services: { ...context.services, performanceMonitor: { getAlertStats } as any },
    });

    const projectOnly = withAlerts(makeContext({ ownerId: 'agent-other' }), { boundProjectId: 'proj-a' });
    const projectData = JSON.parse((await tool.handle({}, projectOnly)).content[0].text);
    expect(projectOnly.services.telemetryService!.getMemoryQuality).toHaveBeenCalledWith('24h', { project_id: 'proj-a' });
    expect(projectData.owner_id).toBeNull();
    expect(projectData).not.toHaveProperty('performance_alerts');
    expect(projectData.search_quality).not.toHaveProperty('gate_drift');

    const agentProject = withAlerts(makeContext({ ownerId: 'agent-c' }), { boundAgentId: 'agent-c', boundProjectId: 'proj-c' });
    await tool.handle({}, agentProject);
    expect(agentProject.services.telemetryService!.getSearchQuality).toHaveBeenCalledWith('24h', { owner_id: 'agent-c', project_id: 'proj-c' });

    const unbound = withAlerts(makeContext(), {});
    expect(JSON.parse((await tool.handle({}, unbound)).content[0].text).performance_alerts.total).toBe(1);
    expect(getAlertStats).toHaveBeenCalledTimes(1);
  });

  it('12) gate_drift 는 전역 범위 요약에만 싣는다', async () => {
    const db = await createGateDriftDb();
    const summary = new TelemetryService(new TelemetryRepository(db)).getRejectionGateDrift();
    const scoped = await tool.handle({}, makeContext({ ownerId: 'agent-123', rejectionGateDrift: summary }));
    expect(JSON.parse(scoped.content[0].text).search_quality).not.toHaveProperty('gate_drift');
    const global = await tool.handle({}, makeContext({ rejectionGateDrift: summary }));
    expect(JSON.parse(global.content[0].text).search_quality.gate_drift.active_baseline).toMatchObject({ id: 2 });
    db.close();
  });

  it('11) search_quality.gate_drift 는 최신 드리프트 판정과 활성 기준을 싣는다', async () => {
    const db = await createGateDriftDb();
    const empty = await tool.handle({}, makeContext({ rejectionGateDrift: new TelemetryService(new TelemetryRepository(db)).getRejectionGateDrift() }));
    const before = JSON.parse(empty.content[0].text).search_quality.gate_drift;
    expect(before.latest_verdict).toBeNull();
    expect(before.active_baseline).toMatchObject({ id: 2, threshold: 0.4, n_items: 11121 });

    const verdict = checkRejectionGateDrift(db, new Date('2026-11-17T00:00:00.000Z'), countActiveMemoryItems)!;
    recordRejectionGateDriftVerdict(db, verdict);
    const summary = new TelemetryService(new TelemetryRepository(db)).getRejectionGateDrift();
    const result = await tool.handle({}, makeContext({ rejectionGateDrift: summary }));
    const gateDrift = JSON.parse(result.content[0].text).search_quality.gate_drift;
    expect(gateDrift.latest_verdict).toEqual(verdict);
    expect(gateDrift.latest_verdict.band.outcome).toBe('reference_pending');
    expect(gateDrift.active_baseline.id).toBe(2);
    db.close();
  });
});

