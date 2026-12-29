/**
 * @memento/core - 라이브러리 진입점
 * createMementoCore로 DB·서비스 초기화 후 서버/앱에서 ToolContext·getToolRegistry 사용.
 */

import { initializeDatabase, closeDatabase as closeDb, type InitializeDatabaseOptions } from './infrastructure/database/sqlite/init.js';
import { initializeServices } from './bootstrap.js';
import { validateAndNormalizeDbPath } from './shared/utils/db-path.js';
import { applyStoredSettingOverrides } from './domains/settings/setting-override-service.js';

export interface MementoCoreOptions {
  dbPath: string;
  /** DB 무결성 사전 검사 위치. stdio 서버가 `off-thread` 로 부른다 (#1913). 기본은 호출 스레드에서 동기. */
  integrityPreflight?: InitializeDatabaseOptions['integrityPreflight'];
  config?: Partial<Record<string, unknown>>;
}

export interface MementoCoreInstance {
  db: import('better-sqlite3').Database;
  services: import('./bootstrap.js').ServerServices;
}

/**
 * Core 인스턴스 생성 (DB 초기화 + 서비스 부트스트랩).
 * 서버는 반환된 db, services로 createToolContext(db, services) 및 getToolRegistry() 사용.
 * dbPath는 검증·정규화 후 사용된다 (규칙: shared/utils/db-path.ts).
 */
export async function createMementoCore(options: MementoCoreOptions): Promise<MementoCoreInstance> {
  const dbPath = validateAndNormalizeDbPath(options.dbPath);
  const db = await initializeDatabase(dbPath, { integrityPreflight: options.integrityPreflight });
  applyStoredSettingOverrides(db);
  const services = await initializeServices(db);
  return { db, services };
}

/** DB 연결 종료 (서버 종료 시 호출) */
export function closeDatabase(db: import('better-sqlite3').Database): void {
  closeDb(db);
}

export { createBackupFile, ensureBackupDir } from './shared/utils/backup-file-mode.js';
export { initializeDatabase } from './infrastructure/database/sqlite/init.js';
export { openReadonlyDatabase } from './infrastructure/database/sqlite/open-readonly.js';
export {
  applyDimensionsZeroCleanup,
  applyRuleRelationCleanup,
  buildDbResidueReport,
  previewDimensionsZeroCleanup,
  previewRuleRelationCleanup,
} from './infrastructure/database/sqlite/db-residue.js';
export { applyStoredSettingOverrides } from './domains/settings/setting-override-service.js';
export { createToolContext, createServerContext } from './context.js';
export {
  getToolRegistry,
  getExposedTools,
  getAllTools,
  CORE_TOOLSET,
  executeTool,
} from './tools/index.js';
export type { ToolsetMode } from './tools/index.js';
export { initializeServices, shutdownServices } from './bootstrap.js';
export type { ServerServices } from './bootstrap.js';
export type { ServerContext } from './context.js';
export type {
  SearchQualityResult,
  MemoryQualityResult,
  FeedbackQualityResult
} from './domains/telemetry/repositories/telemetry-repository.js';

// --- shared (설정·유틸·타입) re-export (서버 thin화용) ---
export { mementoConfig, validateConfig, expandHomeDirPath } from './shared/config/index.js';
export { initAttachmentsAtBoot } from './domains/memory/attachment/attachment-boot.js';
export {
  isLegacyMcpServiceEnabled,
  isModernMcpServiceEnabled,
  parseMcpEraMode,
} from './shared/utils/mcp-era-mode.js';
export type { McpEraMode } from './shared/utils/mcp-era-mode.js';
export {
  isHttpBindHostRemotelyReachable,
  canonicalizeHttpBindHostForListen,
  formatHttpBindHostForUrl,
  evaluateMementoHttpSecurityStartup,
  MementoHttpSecurityStartupError
} from './shared/http/http-bind-policy.js';
export { DatabaseUtils } from './shared/utils/database.js';
export type {
  MemoryReviewStaleAnchorKind as StaleAnchorKind,
  MemoryReviewCandidateSourceRow as SourceRow,
  MemoryReviewCandidateScoreBreakdown as ScoreBreakdown,
  MemoryReviewCandidateSelectionItem as SelectionItem,
  MemoryReviewCandidateSelectionThresholds as Thresholds,
  MemoryReviewCandidateSelectionOptions as Options,
  MemoryReviewQueueControlConfig
} from './domains/memory/review/memory-review-candidate-selection.types.js';
export {
  upsertPendingMemoryReviewCandidates,
  listMemoryReviewCandidates,
  queryMemoryReviewCandidates,
  markMemoryReviewCandidateReviewed,
  markMemoryReviewCandidateDismissed,
  bulkUpdatePendingMemoryReviewCandidates,
  countPendingMemoryReviewCandidatesBySelector,
} from './domains/memory/review/memory-review-candidate-persistence-service.js';
export {
  MEMORY_REVIEW_MEMORY_TYPES,
} from './domains/memory/review/memory-review-candidate-list-query.js';
export {
  computeMemoryReviewQueueHealthLive,
  listMemoryReviewQueueHealthSnapshots,
  maybeRecordMemoryReviewQueueHealthSnapshot,
} from './domains/memory/review/memory-review-queue-health-service.js';
export type {
  MemoryReviewQueueHealthLive,
  ReviewQueueWindowCounts,
  MemoryReviewQueueHealthSnapshotRow,
} from './domains/memory/review/memory-review-queue-health-service.js';
export type {
  MemoryReviewCandidateStatus,
  MemoryReviewCandidateRow,
  MemoryReviewCandidateListItem,
  MemoryReviewCandidatePagination,
  MemoryReviewCandidateFiltersApplied,
  MemoryReviewCandidateUnusedAnchor,
  QueryMemoryReviewCandidatesInput,
  MemoryReviewCandidatesQueryResult,
  UpsertPendingMemoryReviewCandidateInput,
  UpsertPendingMemoryReviewCandidatesResult,
  BulkMemoryReviewCandidateAction,
  BulkMemoryReviewCandidateSelector,
  BulkMemoryReviewCandidatesResult,
  ListMemoryReviewCandidatesQuery,
} from './domains/memory/review/memory-review-candidate-persistence.types.js';
export {
  MemoryReviewCandidateError,
} from './domains/memory/review/memory-review-candidate-persistence-error.js';
export {
  applySupersedeCandidate,
  restoreSupersededMemory,
  dismissSupersedeCandidate,
  keepSupersededMemory,
} from './domains/memory/supersede/supersede-apply-service.js';
export { querySupersedeAutoApplied } from './domains/memory/supersede/supersede-auto-applied-list.js';
export type {
  SupersedeApplyOutcome,
  SupersedeRestoreOutcome,
  SupersedeDismissOutcome,
} from './domains/memory/supersede/supersede-apply-service.js';
export { querySupersedeCandidates } from './domains/memory/supersede/supersede-candidate-list-service.js';
export { SUPERSEDE_CANDIDATE_LIFECYCLE_STATUSES } from './domains/memory/supersede/supersede-candidate-list.types.js';
export type {
  QuerySupersedeCandidatesInput,
  SupersedeCandidateFiltersApplied,
  SupersedeCandidateLifecycleStatus,
  SupersedeCandidateListItem,
  SupersedeCandidatePagination,
  SupersedeCandidatesQueryResult,
} from './domains/memory/supersede/supersede-candidate-list.types.js';
export {
  listRuntimeSettings,
  listSettingEvents,
  revertRuntimeSettingOverride,
  setRuntimeSettingOverride,
} from './domains/settings/setting-override-service.js';
export type {
  ReadOnlySettingView,
  RuntimeSettingView,
  SettingChangeResult,
  SettingEvent,
  SettingEventsResult,
} from './domains/settings/setting-override-service.js';
export {
  parseAdminMemoryItemIdParam,
  getAdminMemoryItemPreviewById,
} from './domains/memory/services/admin-memory-item-preview-service.js';
export type { AdminMemoryItemPreview } from './domains/memory/services/admin-memory-item-preview-service.js';
export { logger } from './shared/utils/logger.js';
export { RetryManager } from './shared/utils/retry-manager.js';
export { getRetryOptions } from './shared/config/retry-options-loader.js';
export {
  decodeFloat32Embedding,
  encodeFloat32Embedding,
} from './shared/utils/embedding-serialization.js';
export { loggingRateLimiter } from './shared/utils/logging-rate-limiter.js';
export type { MemoryItem } from './shared/types/memory.types.js';
export type { ApiScope, ApiTokenEntry } from './shared/types/api-token.js';
export type { IErrorLoggingService } from './shared/interfaces/error-logging.interface.js';
export { ErrorSeverity, ErrorCategory } from './shared/types/error-types.js';
export type { AppErrorContract } from './shared/types/error-types.js';
export { ToolInputValidationError } from './shared/errors/tool-input-validation-error.js';
export { ToolScopeForbiddenError } from './shared/errors/tool-scope-forbidden-error.js';
export {
  MemoryVersionConflictError,
  MEMORY_VERSION_CONFLICT,
  MEMORY_VERSION_CONFLICT_JSON_RPC_CODE,
} from './shared/errors/memory-version-conflict-error.js';
export { getBatchScheduler, resetBatchScheduler } from './infrastructure/scheduler/batch-scheduler.js';
export { BatchJobAlreadyRunningError } from './infrastructure/scheduler/batch-scheduler/batch-scheduler-types.js';

// --- 도메인·인프라 re-export (서버 thin화용) ---
export { getVectorSearchEngine } from './domains/search/algorithms/vector-search-engine.js';
export { HybridSearchEngine } from './domains/search/algorithms/hybrid-search-engine.js';
export { getSlowSearchStats } from './domains/search/algorithms/search-engine/slow-search-monitor.js';
export { MemoryEmbeddingService } from './domains/embedding/services/memory-embedding-service.js';
export { warmUpLocalEmbeddingModel } from './domains/embedding/services/local-model-warm-up.js';
export { MemoryNeighborService, MemoryNotFoundError } from './domains/memory/services/memory-neighbor-service.js';
export { callerErrorKind, clientSafeReason, INTERNAL_ERROR_TEXT } from './shared/errors/caller-error.js';
export { boundOwnerArgumentMismatch, callerHasAgentSlots, callerMemoryScope, callerRecordOwnerId, pinnedBoundValue, projectWriteBinding } from './tools/caller-scope.js';
export { flattenNestedToolFilters } from './tools/flatten-tool-params.js';
export { ACCESS, toolAccess, TOOL_ACCESS, UNDECLARED_TOOL_ACCESS, type ToolAccess } from './tools/tool-access.js';
export { ownerScope, selectIdsInScope, selectInjectionRecordIds } from './shared/utils/owned-ids.js';
export type { CallerMemoryScope } from './shared/utils/owned-ids.js';
export { getPerformanceMonitor } from './domains/monitoring/services/performance-monitor.js';
export { QualityAssuranceService } from './domains/monitoring/services/quality-assurance/quality-assurance-service.js';
export { QualityThresholdManager } from './domains/monitoring/services/quality-assurance/quality-threshold-manager.js';
export { REPORT_FORMATS, isReportFormat } from './domains/monitoring/services/quality-assurance/quality-reporter.js';
export type { ReportFormat } from './domains/monitoring/services/quality-assurance/quality-reporter.js';
export { PIIMasker } from './shared/utils/pii-masker.js';
export { SchemaVersionManager } from './infrastructure/database/sqlite/migration/schema-version-manager.js';
export { MigrationDetector } from './infrastructure/database/sqlite/migration/migration-detector.js';
export type {
  BackupResult,
  CleanupOptions,
  CleanupReport,
} from './infrastructure/database/sqlite/migration/backup-manager.js';
export { createRelationGraph } from './infrastructure/relation-graph-factory.js';
export { sqliteRepositoryProvider } from './infrastructure/database/factories/sqlite-repository-provider.js';
export type { RepositoryProvider } from './shared/ports/repository-provider.port.js';
export { RelationExtractor, type RelationExtractOptions } from './domains/relation/services/relation-extractor.js';
export { hideAttachmentText } from './domains/memory/attachment/attachment-auto-text.js';
export { agentAttachmentLocations, attachmentReaderOf, dashboardAttachmentsOf, openAttachmentDownload, withAttachmentLocations } from './domains/memory/tools/attachment-locations.js';
export { outboundFilter, type OutboundFilter } from './shared/utils/attachment-egress.js';
export {
  RelationQualityValidator,
  type ExpectedRelation,
  type ExtractedRelation,
} from './domains/relation/services/relation-quality-validator.js';
export { RelationEngineSchemaMigration } from './infrastructure/database/sqlite/migration/migrations/005-relation-engine-schema.js';
export {
  EmbeddingReindexService,
} from './domains/embedding/services/embedding-reindex-service.js';
export { getEmbeddingModelFilter } from './shared/config/embedding-models.js';
export type {
  EmbeddingHealthDiagnostics,
  EmbeddingHealthOptions,
  EmbeddingHealthProblem,
  EmbeddingHealthProblemMemory,
  EmbeddingHealthProblemPage,
  EmbeddingReindexOptions,
  EmbeddingReindexResult,
  ReindexByIdsResult,
} from './domains/embedding/services/embedding-reindex-service.js';
export type { EmbeddingProvider } from './shared/types/embedding.types.js';
export {
  AuditHashChainService,
  AuditCoverageError,
  AUDIT_MODE_ENV,
  assertAuditCoverage,
  getAuditMode,
  isStrictAuditAction,
  type AuditAction,
  type AuditChainVerification,
  type AuditCoverageGap,
  type AuditEvidenceMode,
  type AuditLogInput,
  type AuditLogQuery,
  type AuditLogRecord,
  type AuditMode,
  type AuditOutputState,
  type AuditPayloadState,
  type AuditResultStatus,
  type AuditTransport,
  type AuditVerdict,
} from './domains/telemetry/services/audit-hash-chain-service.js';
export { ExtractRelationsTool } from './domains/relation/tools/extract-relations-tool.js';
export { GetRelationsTool } from './domains/relation/tools/get-relations-tool.js';
export { AddRelationTool } from './domains/relation/tools/add-relation-tool.js';
export { RemoveRelationTool } from './domains/relation/tools/remove-relation-tool.js';
export { VisualizeRelationsTool } from './domains/relation/tools/visualize-relations-tool.js';
export { RestoreAnchorsTool } from './domains/anchor/tools/restore-anchors-tool.js';
export { GetMetaMemoryStatsTool } from './domains/monitoring/tools/get-meta-memory-stats-tool.js';
export { ExportMemoriesTool } from './domains/memory/tools/export-memories-tool.js';
export { WipeMemoryTool } from './domains/memory/tools/wipe-memory-tool.js';
export {
  formatMementoResourceUri,
  parseMementoResourceUri,
  type FormatMementoResourceUriInput,
  type MementoResourceKind,
  type MementoResourceUriParts,
} from './shared/utils/memento-resource-uri.js';
export { MigrateEmbeddingsTool } from './tools/migrate-embeddings-tool.js';
export { IntrospectionHealTool } from './domains/memory/introspection/introspection-heal-tool.js';
export type {
  IntrospectionHealOptions,
  IntrospectionHealResult,
} from './domains/memory/introspection/introspection-healing-service.js';
export type { SleepConsolidationRunResult } from './shared/types/consolidation.types.js';
export type { SleepConsolidationServiceDeps } from './domains/consolidation/index.js';

// 개인 지식 Agent (in-process CLI·예시 앱용)
export {
  PersonalKnowledgeAgentService,
  DeterministicMockLlmAdapter,
  ToolContextKnowledgeContextAdapter,
  ToolContextRememberPersistenceAdapter,
  PersonalAgentLlmError,
  parsePersonalAgentLlmEnv,
  createPersonalAgentLlmPort,
  OpenAiChatLlmAdapter,
  GeminiChatLlmAdapter,
  OllamaChatLlmAdapter,
} from './domains/personal-agent/index.js';
export type {
  PersonalKnowledgeAgentDeps,
  KnowledgeCandidate,
  PersonalKnowledgePersistItemResult,
  PersonalAgentLlmErrorCode,
  ParsedPersonalAgentLlmEnv,
  ParsePersonalAgentLlmEnvKeys,
  CreatePersonalAgentLlmPortDeps,
  ILLMPort,
  OpenAiChatLlmAdapterOptions,
  GeminiChatLlmAdapterOptions,
  OllamaChatLlmAdapterOptions,
} from './domains/personal-agent/index.js';

// 타입·인터페이스 re-export (서버/앱에서 사용)
export type { ToolContext, ToolResult, ToolDefinition } from './tools/types.js';
export type { TelemetryPeriod, EventType } from './domains/telemetry/types/telemetry.types.js';
export { TelemetryService } from './domains/telemetry/services/telemetry-service.js';
export { parseSearchCaller } from './domains/telemetry/search-quality/search-caller.js';
export type { SearchCaller } from './shared/types/search.types.js';
export { TelemetryRepository } from './domains/telemetry/repositories/telemetry-repository.js';
export { getUsageAggregator, flushUsageAggregator } from './domains/telemetry/usage/usage-registry.js';
export type { UsageCountKey } from './domains/telemetry/usage/usage-aggregator.js';
export {
  DOCTOR_REPORT_HINT,
  buildIssueDraft,
  buildUsageReport,
  validateUsageReport,
} from './domains/telemetry/usage/usage-report.js';
export type { UsageReport, UsageReportInput, IssueDraft } from './domains/telemetry/usage/usage-report.js';
export { readUsageRows } from './domains/telemetry/usage/usage-report-reader.js';
export { countActiveMemoryItems } from './domains/memory/repositories/memory-item-repository.js';
export { rebaselineRejectionGate } from './domains/telemetry/index.js';
export {
  normalizeClientName,
  normalizeClientVersion,
  normalizeTool,
  normalizeErrorCode,
  loggableClientName,
} from './domains/telemetry/usage/usage-vocabulary.js';
export type {
  ClientName,
  ConnectionMethod,
  ProtocolEra,
  RequestKind,
  UsageErrorCode,
} from './domains/telemetry/usage/usage-vocabulary.js';
export { pacificDateFromUtcIso } from './shared/services/llm-usage/llm-usage-pacific-date.js';
export { TelemetryEventsMigration } from './infrastructure/database/sqlite/migration/migrations/027-telemetry-events.js';
export { TelemetryDailyMetricsMigration } from './infrastructure/database/sqlite/migration/migrations/028-telemetry-daily-metrics.js';
export { MetaMemoryStatsSchemaMigration } from './infrastructure/database/sqlite/migration/migrations/011-meta-memory-stats-schema.js';
export { MemoryReviewCandidateSchemaMigration } from './infrastructure/database/sqlite/migration/migrations/033-memory-review-candidate-schema.js';
export { ReviewQueueHealthSnapshotMigration } from './infrastructure/database/sqlite/migration/migrations/034-review-queue-health-snapshot.js';
export { AgentIntegrationSchemaMigration } from './infrastructure/database/sqlite/migration/migrations/035-agent-integration-schema.js';
export { AgentMemoryPromotionSchemaMigration } from './infrastructure/database/sqlite/migration/migrations/036-agent-memory-promotion-schema.js';
export { SqliteAgentIntegrationRepository } from './infrastructure/database/repositories/sqlite-agent-integration-repository.js';
export {
  AgentIntegrationError,
  AgentLifecycleService,
} from './domains/agent-integration/services/agent-lifecycle-service.js';
export { toNfc, toNfcInput } from './shared/utils/unicode-nfc.js';
export { exceedsJsonDepth, JSON_DEPTH_MESSAGE, MAX_JSON_DEPTH } from './shared/utils/json-depth.js';
export {
  AgentMemoryPromotionService,
} from './domains/agent-integration/services/agent-memory-promotion-service.js';
export {
  AgentSessionSummaryService,
} from './domains/agent-integration/services/agent-session-summary-service.js';
export type {
  AgentMemoryPromotionServiceOptions,
  AgentMemoryPromotionTelemetryEvent,
} from './domains/agent-integration/services/agent-memory-promotion-service.js';
export type {
  AgentIntegrationReasonCode,
  AgentLifecycleServiceOptions,
  AgentSessionSummarizer,
} from './domains/agent-integration/services/agent-lifecycle-service.js';
export type {
  AgentSessionSummaryResult,
  AgentSessionSummaryServiceOptions,
  AgentSummaryTelemetryEvent,
} from './domains/agent-integration/services/agent-session-summary-service.js';
export type {
  AgentCaptureStatus,
  AgentEventType,
  AgentMemoryPromotionCandidate,
  AgentMemoryPromotionCategory,
  AgentMemoryPromotionStatus,
  AgentMemoryPromotionTargetType,
  AgentObservation,
  AgentSession,
  AgentSessionStatus,
  CaptureResult,
  MemoryProvenance,
  ObservationPage,
  PersistedAgentEventInput,
  ProvenanceTrace,
} from './domains/agent-integration/types.js';
export { AgentContextRecallService } from './domains/agent-integration/services/agent-context-recall-service.js';
export {
  AgentContextInjectionService,
} from './domains/agent-integration/services/agent-context-injection-service.js';
export type {
  AgentContextInjectionBundle,
  AgentContextInjectionFailureReason,
  AgentContextInjectionRequest,
  AgentContextInjectionServiceOptions,
  AgentContextInjectionTrigger,
  AgentInjectionBuiltTelemetryEvent,
  AgentInjectionTelemetryEvent,
  AgentInjectionTelemetrySummary,
  AgentInjectionUsageTelemetryEvent,
} from './domains/agent-integration/services/agent-context-injection-service.js';
export type {
  AgentContextCandidate,
  AgentContextRecallRequest,
  AgentContextRecallResult,
  AgentContextRecallServiceOptions,
  AgentContextRecallSource,
  AgentContextScope,
  AgentContextScopeLevel,
  AgentContextSourceResult,
  AgentContextStatus,
  AgentTokenEstimator,
  ExcludedAgentContextItem,
  SelectedAgentContextItem,
} from './domains/agent-integration/services/agent-context-recall-service.js';
export { SqliteHybridAgentContextSource } from './domains/agent-integration/services/sqlite-hybrid-agent-context-source.js';
export type { SqliteHybridAgentContextSourceOptions } from './domains/agent-integration/services/sqlite-hybrid-agent-context-source.js';

export type { RecallResultItem } from './domains/memory/recall/recall-tool.js';

export { readCurrentSchemaVersion } from './shared/utils/schema-version.js';
export {
  exportMemoryJsonl,
  importMemoryJsonl,
  MemoryJsonlSchemaError,
  MemoryJsonlChecksumError,
} from './domains/memory/services/memory-jsonl-portability.js';
export type {
  MemoryJsonlManifest,
  MemoryJsonlRecord,
  MemoryExportOptions,
  MemoryImportOptions,
  MemoryImportResult,
} from './domains/memory/services/memory-jsonl-portability.js';
export {
  listForgettingEvents,
} from './domains/forgetting/repositories/forgetting-event-repository.js';
export { listSoftDeletedMemories } from './domains/forgetting/repositories/memory-delete-transitions.js';
export type { SoftDeletedMemoryPage, SoftDeletedMemoryRow } from './domains/forgetting/repositories/memory-delete-transitions.js';
export { undeleteMemory } from './domains/memory/services/memory-undelete-service.js';
export type { MemoryUndeleteResult } from './domains/memory/services/memory-undelete-service.js';
export type {
  ForgettingEventAction,
  ForgettingEventInsert,
  ForgettingEventRow,
  ListForgettingEventsOptions,
} from './domains/forgetting/repositories/forgetting-event-repository.js';
export { AuditHashChainMigration } from './infrastructure/database/sqlite/migration/migrations/040-audit-hash-chain.js';
export { AuditTransportExpansionMigration } from './infrastructure/database/sqlite/migration/migrations/042-audit-transport-expansion.js';
export { JobRunMigration } from './infrastructure/database/sqlite/migration/migrations/044-job-run.js';
export type { MemoryEmbeddingWrite } from './shared/utils/memory-embedding-write.js';
export {
  WINDOW_PROJECTION_PREFIX,
  WINDOW_CANDIDATE_MIN_CHARS,
} from './shared/utils/window-embedding-write.js';
export { JobRunLogMigration } from './infrastructure/database/sqlite/migration/migrations/046-job-run-log.js';
export {
  JobRunRepository,
  appendJobRunSafe,
} from './infrastructure/scheduler/repositories/job-run-repository.js';
export type {
  JobRunTrigger,
  JobRunInsert,
  JobRunRow,
  ListJobRunsOptions,
  JobRunImpactAggregate,
} from './infrastructure/scheduler/repositories/job-run-repository.js';
export {
  JobRunLogRepository,
} from './infrastructure/scheduler/repositories/job-run-log-repository.js';
export type {
  JobRunLogLevel,
  JobRunLogInsert,
  JobRunLogRow,
  ListJobRunLogsOptions,
} from './infrastructure/scheduler/repositories/job-run-log-repository.js';
export {
  JobRunLogBuffer,
  flushJobRunLogBufferSafe,
} from './infrastructure/scheduler/job-run-log-buffer.js';
export type { JobRunLogBufferLine } from './infrastructure/scheduler/job-run-log-buffer.js';
export {
  isRegisteredManualBatchJobType,
} from './infrastructure/scheduler/batch-scheduler/batch-scheduler-job-runners.js';
export {
  jobRunSummaryFieldsFromBatchJobResult,
} from './infrastructure/scheduler/batch-scheduler/batch-job-result-job-run-summary.js';
export type { JobRunSummaryFields } from './infrastructure/scheduler/batch-scheduler/batch-job-result-job-run-summary.js';
export type { ManualBatchSchedulerJobType } from './infrastructure/scheduler/batch-scheduler/batch-scheduler-job-runners.js';
export {
  resolveBatchSchedulerJobDescription,
} from './infrastructure/scheduler/batch-scheduler/batch-scheduler-job-descriptions.js';
export {
  listExistingVecTables,
  recreateVecTriggers,
  VEC_TRIGGER_NAMES,
} from './infrastructure/database/sqlite/vec-schema.js';
export type { VecCardinalityRow } from './infrastructure/database/sqlite/vec-schema.js';
export {
  listActiveMemoryIdAndContent,
  findAnchorMemorySummaryById,
  queryMemoryGraphNodes,
  queryProjectMemoryStats,
  listProjectMemoryCleanupCandidates,
  deleteProjectMemoriesOlderThan,
  queryMemoryForgettingStatsByType,
  queryMemoryCountsByTypeStats,
  findMemoryProvenancePreviews,
  listRecentMemoryResourceIds,
  findMemoryResourceRowById,
} from './domains/memory/repositories/memory-item-repository.js';
