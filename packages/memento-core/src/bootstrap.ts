/**
 * 공용 부트스트랩 함수
 * HTTP 서버와 MCP 서버가 공통으로 사용하는 서비스 초기화 로직
 * @memento/core 내부: createMementoCore에서 사용
 */

import Database from 'better-sqlite3';
import { mementoConfig } from './shared/config/index.js';
import type { SearchEngine } from './domains/search/algorithms/search-engine.js';
import { HybridSearchEngine } from './domains/search/algorithms/hybrid-search-engine.js';
import { createSearchEmbeddingAndOptimizerServices } from './bootstrap/search-and-embedding.js';
import { MemoryEmbeddingService } from './domains/embedding/services/memory-embedding-service.js';
import { ForgettingPolicyService } from './domains/forgetting/services/forgetting-policy-service.js';
import { getPerformanceMonitor } from './domains/monitoring/services/performance-monitor.js';
import { ErrorLoggingService } from './domains/monitoring/services/error-logging-service.js';
import { createAnchorStack } from './bootstrap/anchor-stack.js';
import { createMetaMemoryService } from './bootstrap/write-and-meta.js';
import { createMonitoringAndSchedulers } from './bootstrap/monitoring-schedulers.js';
import { createBatchTelemetryRelationAndSleep } from './bootstrap/batch-telemetry-relation.js';
import { createRuntimeDiagnosticsSampler } from './bootstrap/runtime-diagnostics-sampler.js';
import { startFailureAndReflexion } from './bootstrap/failure-reflexion.js';
import type { AnchorManager } from './domains/anchor/services/anchor/anchor-manager.js';
import type { FailureDetector } from './domains/monitoring/services/failure-detector.js';
import type { IBatchScheduler } from './shared/interfaces/batch-scheduler.interface.js';
import type { IDatabaseOptimizer } from './shared/interfaces/database-optimizer.interface.js';
import type { IReflexionWorker } from './shared/interfaces/reflexion-worker.interface.js';
import { getVectorSearchEngine } from './domains/search/algorithms/vector-search-engine.js';
import { SleepConsolidationService } from './domains/consolidation/services/sleep-consolidation-service.js';
import type { RelationGraphPort } from './domains/relation/ports/relation-graph.port.js';
import type { RepositoryProvider } from './shared/ports/repository-provider.port.js';
import { sqliteRepositoryProvider } from './infrastructure/database/factories/sqlite-repository-provider.js';
import { WalCheckpointScheduler } from './infrastructure/database/wal-checkpoint-scheduler.js';
import { DatabaseLockMonitor } from './infrastructure/database/database-lock-monitor.js';
import type { MetaMemoryService } from './domains/memory/introspection/meta-memory-service.js';
import { IntrospectionScanCache } from './domains/memory/introspection/introspection-scan-cache.js';
import { TelemetryService } from './domains/telemetry/services/telemetry-service.js';
import { RuntimeDiagnosticsLogger } from './domains/monitoring/services/runtime-diagnostics-logger.js';
import { logger } from './shared/utils/logger.js';
import { resetBatchScheduler } from './infrastructure/scheduler/batch-scheduler.js';
import { appendJobRunSafe } from './infrastructure/scheduler/repositories/job-run-repository.js';
import type { LlmUsageRepository } from './shared/services/llm-usage/llm-usage-repository.js';
import {
  startAttachmentTranscription,
  type AttachmentTranscriptionHandle
} from './domains/memory/attachment/attachment-transcription-boot.js';
import {
  startAttachmentDescription,
  type AttachmentDescriptionHandle,
  type DescriptionBootOptions
} from './domains/memory/attachment/attachment-description-boot.js';
import { startAttachmentStore, type AttachmentStoreHandle } from './domains/memory/attachment/attachment-store-boot.js';

export interface ServerServices {
  searchEngine: SearchEngine;
  hybridSearchEngine: HybridSearchEngine;
  embeddingService: MemoryEmbeddingService;
  forgettingPolicyService: ForgettingPolicyService;
  performanceMonitor: ReturnType<typeof getPerformanceMonitor>;
  databaseOptimizer: IDatabaseOptimizer;
  errorLoggingService: ErrorLoggingService;
  metaMemoryService: MetaMemoryService;
  anchorManager: AnchorManager;
  relationGraph: RelationGraphPort;
  /** 저장소 port (#1328) */
  repositories: RepositoryProvider;
  failureDetector: FailureDetector;
  reflexionWorker?: IReflexionWorker;
  walCheckpointScheduler: WalCheckpointScheduler;
  databaseLockMonitor: DatabaseLockMonitor;
  vectorSearchEngine: ReturnType<typeof getVectorSearchEngine>;
  batchScheduler?: IBatchScheduler;
  /** Issue #21 Phase B: 인트로스펙션 스캔 결과 캐시 (recall/get_meta_memory_stats/get_introspection_summary용) */
  introspectionScanCache?: IntrospectionScanCache;
  /** 005 sleep consolidation */
  sleepConsolidationService?: SleepConsolidationService;
  /** 006 observability telemetry */
  telemetryService?: TelemetryService;
  /** #1546 feature-level LLM usage rows */
  llmUsageRepository?: LlmUsageRepository;
  /** 런타임 샘플 및 부트스트랩 이벤트 진단 로거 */
  runtimeDiagnosticsLogger?: RuntimeDiagnosticsLogger;
  /** diagnostics sampler cleanup hook */
  runtimeDiagnosticsSamplerCleanup?: () => Promise<void>;
  /** #1937 받아쓰기 일꾼. 꺼졌거나 실행기가 없으면 없음 */
  attachmentTranscription?: AttachmentTranscriptionHandle | null;
  /** #1937 그림 설명 일꾼. 꺼졌거나 명령을 못 쓰면 없음 */
  attachmentDescription?: AttachmentDescriptionHandle | null;
  /** #1937 복사본 정리. 메모리 DB 이거나 표가 없으면 없음 */
  attachmentStore?: AttachmentStoreHandle | null;
}

export async function initializeServices(db: Database.Database): Promise<ServerServices> {
  try {
    const repositories = sqliteRepositoryProvider;
    const {
      searchEngine,
      embeddingService,
      hybridSearchEngine,
      forgettingPolicyService,
      databaseOptimizer,
    } = createSearchEmbeddingAndOptimizerServices(db, repositories);
    const { wireSettingRuntimeReapply, captureBaselineWithoutThrowing } = await import('./bootstrap/setting-runtime-apply-wiring.js');
    wireSettingRuntimeReapply(hybridSearchEngine, db);
    captureBaselineWithoutThrowing(db, 'startup');
    const errorLoggingService = new ErrorLoggingService();
    const { vectorSearchEngine, anchorManager, anchorSearchService } = await createAnchorStack(
      db,
      embeddingService,
      hybridSearchEngine,
      errorLoggingService
    );
    const { failureDetector, reflexionWorker } = await startFailureAndReflexion(db);
    const {
      performanceMonitor,
      runtimeDiagnosticsLogger,
      walCheckpointScheduler,
      databaseLockMonitor
    } = await createMonitoringAndSchedulers(db);
    const { metaMemoryService } = createMetaMemoryService(db);
    const {
      introspectionScanCache,
      batchScheduler,
      telemetryService,
      llmUsageRepository,
      relationGraph,
      sleepConsolidationService
    } = await createBatchTelemetryRelationAndSleep(
      db,
      embeddingService,
      runtimeDiagnosticsLogger,
      reflexionWorker,
      anchorManager,
      mementoConfig.walCheckpointEnabled ? walCheckpointScheduler : undefined,
      mementoConfig.dbLockMonitorEnabled ? databaseLockMonitor : undefined
    );
    anchorSearchService.setRelationGraph(relationGraph);
    hybridSearchEngine.setRelationGraph(relationGraph);
    const { runtimeDiagnosticsSamplerCleanup } = createRuntimeDiagnosticsSampler({
      mementoConfig,
      batchScheduler,
      runtimeDiagnosticsLogger
    });
    const jobOptions: Pick<DescriptionBootOptions, 'augmentation' | 'recordRun'> = {
      augmentation: { embeddingService, relationGraph },
      recordRun: (on, run) => appendJobRunSafe(on, run, (message) => logger.warn(message, { code: 'job_run_append_failed' })),
    };
    let attachmentTranscription: AttachmentTranscriptionHandle | null = null;
    try {
      attachmentTranscription = await startAttachmentTranscription(db, jobOptions);
    } catch (error) {
      logger.warn('받아쓰기 일꾼 시작 실패', { code: (error as { code?: unknown })?.code });
    }
    let attachmentDescription: AttachmentDescriptionHandle | null = null;
    try {
      attachmentDescription = await startAttachmentDescription(db, jobOptions);
    } catch (error) {
      logger.warn('그림 설명 일꾼 시작 실패', { code: (error as { code?: unknown })?.code });
    }
    let attachmentStore: AttachmentStoreHandle | null = null;
    try {
      attachmentStore = await startAttachmentStore(db);
    } catch (error) {
      logger.warn('복사본 정리 시작 실패', { code: (error as { code?: unknown })?.code });
    }

    return {
      searchEngine,
      hybridSearchEngine,
      vectorSearchEngine,
      embeddingService,
      forgettingPolicyService,
      performanceMonitor,
      databaseOptimizer,
      errorLoggingService,
      metaMemoryService,
      anchorManager,
      relationGraph,
      repositories,
      failureDetector,
      reflexionWorker,
      walCheckpointScheduler,
      databaseLockMonitor,
      batchScheduler,
      introspectionScanCache,
      sleepConsolidationService,
      telemetryService,
      llmUsageRepository,
      runtimeDiagnosticsLogger,
      runtimeDiagnosticsSamplerCleanup,
      attachmentTranscription,
      attachmentDescription,
      attachmentStore
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    throw new Error(`서비스 초기화 실패: ${errorMessage}`, { cause: error });
  }
}

/**
 * initializeServices 가 띄운 백그라운드 자원을 역순으로 멈춘다 (#1032).
 *
 * 이 함수는 절대 throw 하지 않는다. 종료 경로에서 한 자원의 실패가 나머지 정리를
 * 막으면 안 되기 때문이다. 각 단계를 개별 try/catch 로 감싸고 실패는 로그만 남긴다.
 *
 * DB 는 닫지 않는다. initializeServices 가 DB 를 열지 않으므로 대칭을 유지한다 —
 * DB 수명은 호출부가 관리한다.
 */
export async function shutdownServices(services: ServerServices | null | undefined): Promise<void> {
  if (!services) {
    return;
  }

  // 자식을 기다리는 유예가 겹치게 함께 멈춘다. docker 의 종료 유예 안에 끝나야 한다
  const stops = await Promise.allSettled([
    services.attachmentTranscription?.stop(),
    services.attachmentDescription?.stop(),
    services.attachmentStore?.stop(),
  ]);
  stops.forEach((stop, i) => {
    if (stop.status === 'rejected') {
      logger.warn(`${['받아쓰기 일꾼', '그림 설명 일꾼', '복사본 정리'][i]} 중지 실패`, { code: (stop.reason as { code?: unknown })?.code });
    }
  });

  try {
    await services.runtimeDiagnosticsSamplerCleanup?.();
  } catch (error) {
    logger.warn('런타임 진단 샘플러 중지 실패', { error });
  }

  try {
    await services.reflexionWorker?.stop();
  } catch (error) {
    logger.warn('ReflexionWorker 중지 실패', { error });
  }

  try {
    await services.batchScheduler?.stop();
  } catch (error) {
    logger.warn('배치 스케줄러 중지 실패', { error });
  }

  try {
    await services.walCheckpointScheduler?.stop();
  } catch (error) {
    logger.warn('WAL 체크포인트 스케줄러 중지 실패', { error });
  }

  try {
    services.databaseLockMonitor?.stop();
  } catch (error) {
    logger.warn('데이터베이스 락 모니터 중지 실패', { error });
  }

  try {
    resetBatchScheduler();
  } catch (error) {
    logger.warn('BatchScheduler 싱글톤 리셋 실패', { error });
  }

  try {
    const { unwireSettingRuntimeReapply } = await import('./bootstrap/setting-runtime-apply-wiring.js');
    unwireSettingRuntimeReapply();
  } catch (error) {
    logger.warn('설정 재적용 훅 해제 실패', { error });
  }
}
