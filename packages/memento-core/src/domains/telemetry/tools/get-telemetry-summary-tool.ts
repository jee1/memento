/**
 * get_telemetry_summary MCP 도구 — immutable baseline spec:
 * https://github.com/jee1/memento/blob/44ad88e2583b6486a30ca362729c68ebdeb45702/specs/007-telemetry-cli-mcp/spec.md
 *
 * 에이전트가 자신의 검색 품질·메모리 품질 지표를 조회합니다.
 * ALS context에서 ownerId를 자동으로 추출합니다.
 */

import { clientSafeReason } from '../../../shared/errors/caller-error.js';
import { BaseTool } from '../../../tools/base-tool.js';
import type { ToolContext, ToolResult } from '../../../tools/types.js';
import type { TelemetryPeriod } from '../types/telemetry.types.js';
import { callerAggregateScope, unboundOnly } from '../../../tools/caller-scope.js';

const ALLOWED_PERIODS: TelemetryPeriod[] = ['24h', '7d', '30d'];

const GetTelemetrySummarySchema = {
  type: 'object' as const,
  properties: {
    period: {
      type: 'string',
      enum: ['24h', '7d', '30d'],
      description: '조회 기간 (기본값: 24h)',
    },
  },
  required: [],
};

export class GetTelemetrySummaryTool extends BaseTool {
  constructor() {
    super(
      'get_telemetry_summary',
      '현재 에이전트(또는 글로벌)의 검색 품질·메모리 품질 텔레메트리 지표를 반환합니다. period로 조회 기간(24h/7d/30d)을 선택할 수 있습니다.',
      GetTelemetrySummarySchema
    );
  }

  async handle(params: unknown, context: ToolContext): Promise<ToolResult> {
    // period 파싱 및 유효성 검증
    const rawPeriod =
      params && typeof params === 'object' && !Array.isArray(params)
        ? (params as Record<string, unknown>).period
        : undefined;

    const period: TelemetryPeriod = (rawPeriod as TelemetryPeriod) ?? '24h';

    if (rawPeriod !== undefined && !ALLOWED_PERIODS.includes(rawPeriod as TelemetryPeriod)) {
      return this.createErrorResult('Invalid period. Allowed: 24h, 7d, 30d');
    }

    // 묶인 호출은 묶인 owner, project 로만 센다. 묶이지 않은 호출은 ALS context 의 owner(없으면 전체)
    const scope = callerAggregateScope(context, context.services.telemetryService?.getContext()?.ownerId);

    try {
      const telemetryService = context.services.telemetryService;
      if (!telemetryService) {
        return this.createErrorResult('TelemetryService가 초기화되지 않았습니다');
      }

      const searchResult = telemetryService.getSearchQuality(period, scope);
      // 기준 기록과 판정은 owner 로 나누지 않는 전역 값이라 전역 범위 요약에만 싣는다.
      const gateDrift = Object.keys(scope).length === 0 ? telemetryService.getRejectionGateDrift() : null;
      const memoryResult = telemetryService.getMemoryQuality(period, scope);
      const consolidationQuality = telemetryService.getConsolidationQuality(period, scope);
      const feedbackQuality = telemetryService.getFeedbackQuality(period, scope);
      // 성능 알림은 서버 전체 값이라 묶인 호출에는 싣지 않는다
      const performanceAlerts = unboundOnly(context, () => context.services.performanceMonitor?.getAlertStats() ?? {
        total: 0,
        active: 0,
        resolved: 0,
        byType: {},
        bySeverity: {},
        recent: [],
      });

      const result = {
        period,
        owner_id: scope.owner_id ?? null,
        search_quality: {
          search_count: searchResult.search_count,
          avg_latency_ms: searchResult.avg_latency_ms,
          p95_latency_ms: searchResult.p95_latency_ms,
          empty_retrieval_rate: searchResult.empty_retrieval_rate,
          avg_candidate_count: searchResult.avg_candidate_count,
          top_k_selected_rate: searchResult.top_k_selected_rate,
          text_candidate_count: searchResult.text_candidate_count,
          vector_candidate_count: searchResult.vector_candidate_count,
          union_candidate_count: searchResult.union_candidate_count,
          reranked_count: searchResult.reranked_count,
          selected_count: searchResult.selected_count,
          ranking_versions: searchResult.ranking_versions,
          rejection_rate: searchResult.rejection_rate,
          rejection_decided_count: searchResult.rejection_decided_count,
          fail_open_count: searchResult.fail_open_count,
          ...(gateDrift && {
            gate_drift: {
              latest_verdict: gateDrift.latest_verdict,
              active_baseline: gateDrift.active_baseline,
            },
          }),
        },
        memory_quality: {
          total_memories: memoryResult.total_memories,
          type_distribution: memoryResult.type_distribution,
          duplicate_write_rate_24h: memoryResult.duplicate_write_rate_24h,
          relation_coverage_ratio: memoryResult.relation_coverage_ratio,
          orphan_memory_ratio: memoryResult.orphan_memory_ratio,
        },
        consolidation_quality: {
          episodic_consolidation_rate: consolidationQuality.episodic_consolidation_rate,
          cluster_processing_efficiency: consolidationQuality.cluster_processing_efficiency,
          recent_semantic_count_7d: consolidationQuality.recent_semantic_count_7d,
          pipeline_error_count: consolidationQuality.pipeline_error_count,
        },
        feedback_quality: {
          helpful_rate: feedbackQuality.helpful_rate,
          positive_count: feedbackQuality.positive_count,
          negative_count: feedbackQuality.negative_count,
          feedback_with_ranking_context_count: feedbackQuality.feedback_with_ranking_context_count,
          recall_count: feedbackQuality.recall_count,
          recall_without_feedback_rate: feedbackQuality.recall_without_feedback_rate,
        },
        ...(performanceAlerts && {
          performance_alerts: {
            total: performanceAlerts.total,
            active: performanceAlerts.active,
            resolved: performanceAlerts.resolved,
            by_type: performanceAlerts.byType,
            by_severity: performanceAlerts.bySeverity,
            recent: performanceAlerts.recent,
          },
        }),
        timestamp: new Date().toISOString(),
      };

      return this.createSuccessResult(result);
    } catch (err) {
      return this.createErrorResult(clientSafeReason(err, 'telemetry summary 조회 실패'));
    }
  }
}
