import Database from 'better-sqlite3';
import { mementoConfig } from '../shared/config/index.js';
import { getBatchScheduler } from '../infrastructure/scheduler/batch-scheduler.js';
import { SleepConsolidationService } from '../domains/consolidation/services/sleep-consolidation-service.js';
import { createClusterJudge } from '../domains/consolidation/services/cluster-judge.js';
import { ClusterJudgeScoreRepository } from '../domains/consolidation/repositories/consolidation-cache-repository.js';
import { createRelationGraph } from '../infrastructure/relation-graph-factory.js';
import { IntrospectionScanCache } from '../domains/memory/introspection/introspection-scan-cache.js';
import { TelemetryRepository } from '../domains/telemetry/repositories/telemetry-repository.js';
import { LlmUsageRepository } from '../shared/services/llm-usage/llm-usage-repository.js';
import { setLlmUsageRepository } from '../shared/services/llm-usage/llm-usage-recorder.js';
import { TelemetryService } from '../domains/telemetry/services/telemetry-service.js';
import type { MemoryEmbeddingService } from '../domains/embedding/services/memory-embedding-service.js';
import type { RuntimeDiagnosticsLogger } from '../domains/monitoring/services/runtime-diagnostics-logger.js';
import type { IReflexionWorker } from '../shared/interfaces/reflexion-worker.interface.js';
import type { AnchorManager } from '../domains/anchor/services/anchor/anchor-manager.js';
import type { WalCheckpointScheduler } from '../infrastructure/database/wal-checkpoint-scheduler.js';
import type { DatabaseLockMonitor } from '../infrastructure/database/database-lock-monitor.js';

export async function createBatchTelemetryRelationAndSleep(
  db: Database.Database,
  embeddingService: MemoryEmbeddingService,
  runtimeDiagnosticsLogger: RuntimeDiagnosticsLogger,
  reflexionWorker: IReflexionWorker | undefined,
  anchorManager?: AnchorManager,
  walCheckpointScheduler?: WalCheckpointScheduler,
  databaseLockMonitor?: DatabaseLockMonitor
): Promise<{
  introspectionScanCache: IntrospectionScanCache;
  telemetryRepository: TelemetryRepository;
  llmUsageRepository: LlmUsageRepository;
  batchScheduler: ReturnType<typeof getBatchScheduler>;
  telemetryService: TelemetryService;
  relationGraph: ReturnType<typeof createRelationGraph>;
  sleepConsolidationService: SleepConsolidationService;
}> {
  const introspectionScanCache = new IntrospectionScanCache();
  const telemetryRepository = new TelemetryRepository(db);
  const llmUsageRepository = new LlmUsageRepository(db);
  setLlmUsageRepository(llmUsageRepository);
  const batchScheduler = getBatchScheduler();
  batchScheduler.setDatabaseMaintenance(
    walCheckpointScheduler ?? null,
    databaseLockMonitor ?? null
  );
  batchScheduler.setDiagnosticsLogger(runtimeDiagnosticsLogger);
  batchScheduler.setTelemetryCleanupRepository(telemetryRepository);
  const telemetryService = new TelemetryService(telemetryRepository, () => getBatchScheduler());
  batchScheduler.setIntrospectionScanCache(introspectionScanCache);
  if (anchorManager) {
    batchScheduler.setAnchorManager(anchorManager);
  }
  const relationGraph = createRelationGraph(db);
  const sleepConsolidationService = new SleepConsolidationService(db, {
    relationGraph: relationGraph,
    memoryEmbeddingService: embeddingService,
    telemetryService,
    clusterJudge: createClusterJudge(
      mementoConfig.typesafeApiKey,
      mementoConfig.typesafeModel,
      new ClusterJudgeScoreRepository(db)
    )
  });
  batchScheduler.setSleepConsolidationService(sleepConsolidationService);
  await batchScheduler.start(db, reflexionWorker, mementoConfig.batchSchedulerEnabled);

  return {
    introspectionScanCache,
    telemetryRepository,
    llmUsageRepository,
    batchScheduler,
    telemetryService,
    relationGraph,
    sleepConsolidationService
  };
}
