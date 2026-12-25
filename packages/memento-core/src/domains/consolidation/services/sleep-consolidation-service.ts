/**
 * Sleep consolidation 오케스트레이터
 */

import type Database from 'better-sqlite3';
import type { AddRelationOptions, IRelationGraph } from '../../../shared/types/relation-graph.js';
import type {
  ConsolidationCluster,
  SleepConsolidationRunResult
} from '../../../shared/types/consolidation.types.js';
import type { RelationType } from '../../../shared/types/relation.js';
import type { MemoryType } from '../../../shared/types/memory.types.js';
import { DatabaseUtils } from '../../../shared/utils/database.js';
import { SLEEP_CONSOLIDATION_TOOL } from '../../../shared/utils/memory-filter-sql.js';
import { type Outbound, type OutboundText, outboundTextFrom, splitOutbound } from '../../../shared/utils/attachment-egress.js';
import { cosineSimilarity } from '../../../shared/utils/vector-math.js';
import { mcpLogger } from '../../../shared/utils/mcp-logger.js';
import { MemoryEmbeddingService } from '../../embedding/index.js';
import { ConsolidationRepository, type EpisodicCandidateRow } from '../repositories/consolidation-repository.js';
import { LabelFreeVectorRepository, type LabelFreeVectorRow } from '../repositories/consolidation-cache-repository.js';
import { ClusteringService } from './clustering-service.js';
import { SummarizationService } from './summarization-service.js';
import { stripMemoryTemplateLabels } from '../../../shared/utils/template-label-normalizer.js';
import { hashMemoryContent } from '../../../shared/utils/memory-content-hash.js';
import type { ClusterJudgePair, IClusterJudge } from './cluster-judge.js';
import { getClusterJudgeThreshold } from '../../../shared/config/cluster-judge-config.js';
import { getConsolidationMode } from '../../../shared/config/consolidation-mode-config.js';
import { LOCAL_EMBEDDING_MODEL } from '../../../shared/config/embedding-models.js';
import type { TelemetryService } from '../../telemetry/index.js';
import type { Outcome } from '../../telemetry/index.js';

interface SleepConsolidationRunOptions {
  dryRun?: boolean;
  ownerIdFilter?: string | null;
  lookbackDays?: number;
}

/** 부트스트랩에서 `createRelationGraph(db)` 등으로 주입 (domains → infrastructure 직접 의존 금지) */
export interface SleepConsolidationServiceDeps {
  relationGraph: IRelationGraph;
  /** remember/검색과 동일 인스턴스를 넘기면 쿼리·저장 임베딩 정책이 일치한다. 미지정 시 내부에서 새로 생성. */
  memoryEmbeddingService?: MemoryEmbeddingService;
  consolidationRepository?: ConsolidationRepository;
  /** #1972: 라벨 뗀 벡터를 재기동 뒤에도 쓴다. 미지정 시 같은 DB 의 표를 쓴다. */
  labelFreeVectorStore?: LabelFreeVectorRepository;
  clusteringService?: ClusteringService;
  summarizationService?: SummarizationService;
  /** 006: consolidation.performed 텔레메트리 */
  telemetryService?: TelemetryService;
  /** #1225: verifies cluster members and merge targets. null/undefined = cosine only. */
  clusterJudge?: IClusterJudge | null;
}

function newSemanticId(): string {
  return `mem_${crypto.randomUUID().replace(/-/g, '')}`;
}

/** #1972: 라벨 뗀 벡터를 DB 에 이 건수마다 쓴다 */
const LABEL_FREE_FLUSH_EVERY = 200;

const REL_EXTRACTED_FROM: RelationType = 'extracted_from';
const REL_SUPPORTED_BY: RelationType = 'supported_by';
const REL_REFERENCES: RelationType = 'REFERENCES';

function getMergeSimilarityThreshold(): number {
  const fallback = LOCAL_EMBEDDING_MODEL.memorySimilarity.consolidationMerge;
  const raw = process.env.CONSOLIDATION_MERGE_SIMILARITY_THRESHOLD;
  const n = raw ? parseFloat(raw) : fallback;
  return Number.isFinite(n) && n > 0 && n <= 1 ? n : fallback;
}

function mergeOriginSourceJson(existingJson: string, clusterIds: string[]): string {
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(existingJson || '{}') as Record<string, unknown>;
  } catch {
    o = {};
  }
  const rawCtx = o.context;
  const ctx =
    rawCtx && typeof rawCtx === 'object'
      ? ({ ...(rawCtx as Record<string, unknown>) } as Record<string, unknown>)
      : ({} as Record<string, unknown>);
  const prev = Array.isArray(ctx.source_episodic_ids)
    ? (ctx.source_episodic_ids as string[])
    : [];
  const mergedIds = [...new Set([...prev, ...clusterIds])];
  return JSON.stringify({
    ...o,
    tool: o.tool ?? SLEEP_CONSOLIDATION_TOOL,
    context: {
      ...ctx,
      source_episodic_ids: mergedIds,
      merge_resummarize: true
    }
  });
}

export class SleepConsolidationService {
  /** 프로세스당 단일 인스턴스(bootstrap) 기준 동시 실행 방지 — static이면 테스트 간 상태가 오염된다 */
  private activeRun: Promise<void> | null = null;

  private readonly repo: ConsolidationRepository;
  private readonly clustering: ClusteringService;
  private readonly summarization: SummarizationService;
  private readonly relationGraph: IRelationGraph;
  private readonly memoryEmbedding: MemoryEmbeddingService;
  private readonly telemetryService?: TelemetryService;
  private readonly clusterJudge: IClusterJudge | null;
  /**
   * #1771: 라벨 뗀 벡터를 실행 사이에 둔다. 같은 글이면 같은 벡터인데 매시간 후보 수백 건을 다시
   * 임베딩했고, 로컬 임베딩 LRU(256)보다 후보가 많아 캐시가 한 건도 맞히지 못했다.
   */
  private readonly labelFreeVectors = new Map<string, { key: string; vector: number[] }>();
  /** #1972: 재기동 뒤 첫 실행에서 한 번 DB 에서 읽어 위 Map 을 채운다. 실패하면 다시 임베딩한다. */
  private labelFreeVectorsLoaded = false;
  private readonly labelFreeStore: LabelFreeVectorRepository;

  constructor(
    private readonly db: Database.Database,
    deps: SleepConsolidationServiceDeps
  ) {
    this.repo = deps.consolidationRepository ?? new ConsolidationRepository(db);
    this.labelFreeStore = deps.labelFreeVectorStore ?? new LabelFreeVectorRepository(db);
    this.clustering = deps.clusteringService ?? new ClusteringService();
    this.summarization = deps.summarizationService ?? new SummarizationService();
    this.relationGraph = deps.relationGraph;
    this.memoryEmbedding = deps.memoryEmbeddingService ?? new MemoryEmbeddingService();
    this.telemetryService = deps.telemetryService;
    this.clusterJudge = deps.clusterJudge ?? null;
  }

  /**
   * 동시 실행 방지 (배치 + admin 공용)
   */
  isRunning(): boolean {
    return this.activeRun !== null;
  }

  /**
   * 요약과 가장 비슷한 같은 owner 의 시맨틱(병합 임계값 이상)을 찾는다.
   * judge 가 있으면 judge 가 거부한 대상은 버린다.
   */
  private async findMergeTarget(
    clusterId: string,
    ownerId: string | null,
    summaryText: OutboundText
  ): Promise<{ id: string; content: OutboundText; originSource: string } | null> {
    const mergeTh = getMergeSimilarityThreshold();
    const uni = this.memoryEmbedding.getUnifiedEmbeddingService();
    const similar: Array<{ sim: number; semantic: { id: string; content: string; originSource: string } }> = [];
    const sumEmbRes = await uni.generateEmbedding(summaryText);
    if (sumEmbRes?.embedding && Array.isArray(sumEmbRes.embedding)) {
      const sumVec = sumEmbRes.embedding as number[];
      // 후보 벡터는 저장된 것을 읽는다. 예전에는 후보마다 generateEmbedding 을 다시
      // 호출했는데, 모든 후보는 저장 시점에 이미 임베딩된 상태라 결과가 같으면서
      // 클러스터 하나에 시맨틱 수만큼 모델 추론이 돌았다 (#917).
      const semantics = this.repo.findSemanticsByOwner(ownerId, {
        provider: sumEmbRes.provider,
        model: sumEmbRes.model
      });
      let withoutEmbedding = 0;
      for (const sem of semantics) {
        if (!sem.embedding) {
          withoutEmbedding++;
          continue;
        }
        const sim = cosineSimilarity(sumVec, sem.embedding);
        if (sim >= mergeTh) {
          similar.push({ sim, semantic: sem });
        }
      }
      if (withoutEmbedding > 0) {
        // 현재 모델 벡터가 없는 후보는 비교할 수 없어 병합에서 빠진다. 모델을 바꾸고
        // 재색인이 끝나지 않은 상태면 여기서 조용히 중복 시맨틱이 쌓이므로 남긴다.
        mcpLogger.logServer('warn', '현재 모델 임베딩이 없는 시맨틱은 병합 후보에서 제외', {
          clusterId,
          ownerId,
          provider: sumEmbRes.provider ?? null,
          model: sumEmbRes.model ?? null,
          withoutEmbedding,
          candidateCount: semantics.length
        });
      }
    }

    // 병합 대상의 본문은 판정기와 요약 모델로 간다. 첨부 글을 뺀 나머지에서 가장 비슷한 것을 고른다 (#1937)
    similar.sort((a, b) => b.sim - a.sim);
    const [sendableTarget] = splitOutbound(this.db, similar.map(({ semantic }) => semantic)).sendable;
    if (!sendableTarget) {
      return null;
    }

    if (this.clusterJudge) {
      const [judged] = await this.clusterJudge.scorePairs([{ a: summaryText, b: sendableTarget.content }]);
      const score = judged?.score;
      const accepted = typeof score === 'number' && score >= getClusterJudgeThreshold();
      mcpLogger.logServer('info', 'Consolidation judge: merge target', {
        clusterId,
        mergeTargetId: sendableTarget.id,
        score: Number.isFinite(score) ? score : null,
        accepted,
        cacheHit: judged?.cacheHit ?? false
      });
      if (!accepted) {
        return null;
      }
    }

    return sendableTarget;
  }

  async run(options: SleepConsolidationRunOptions = {}): Promise<SleepConsolidationRunResult> {
    if (this.activeRun) {
      return {
        runAt: new Date().toISOString(),
        durationMs: 0,
        clustersFound: 0,
        clustersProcessed: 0,
        clustersSkipped: 0,
        semanticsCreated: 0,
        semanticsMerged: 0,
        episodicsConsolidated: 0,
        errors: [],
        skippedDueToConcurrentRun: true
      };
    }
    let release!: () => void;
    const done = new Promise<void>(resolve => {
      release = resolve;
    });
    this.activeRun = done;

    const started = Date.now();
    const runAt = new Date().toISOString();
    const consolidationMode = getConsolidationMode();
    const result: SleepConsolidationRunResult = {
      runAt,
      durationMs: 0,
      consolidationMode,
      clustersFound: 0,
      clustersProcessed: 0,
      clustersSkipped: 0,
      semanticsCreated: 0,
      semanticsMerged: 0,
      episodicsConsolidated: 0,
      errors: []
    };

    let runThrew = false;
    try {
      const lookback = options.lookbackDays ?? this.repo.getLookbackDays();
      const ownerFilter = options.ownerIdFilter ?? null;
      const found = this.repo.findEpisodicCandidates(ownerFilter, lookback);
      // 첨부 기억은 군집을 짓기 전에 뺀다. 판정에서 빼면 점수 없는 구성원이 되어 군집 전체가 미뤄진다 (#1937)
      const outbound = this.clusterJudge || consolidationMode === 'summarize' ? splitOutbound(this.db, found).sendable : null;
      const candidates: EpisodicCandidateRow[] = outbound ?? found;
      const provider = this.memoryEmbedding.getUnifiedEmbeddingService?.()?.getCurrentProviderName?.() ?? undefined;
      const embMap = this.repo.loadEmbeddingsMap(candidates.map(c => c.id), provider ? { provider } : {});
      const fullCandidateSet = ownerFilter === null && options.lookbackDays === undefined;
      await this.useLabelFreeEmbeddings(candidates, embMap, provider, fullCandidateSet);
      const { clusters, deferredClusters } = await this.verifyClustersWithJudge(
        this.clustering.buildClusters(candidates, embMap),
        outbound ?? []
      );
      result.clustersFound = clusters.length;
      result.judgeDeferredClusters = deferredClusters;

      if (options.dryRun) {
        result.clustersSkipped = clusters.length;
        result.durationMs = Date.now() - started;
        return result;
      }

      const byId = new Map(candidates.map(c => [c.id, c]));

      let stopRemainingClusters = false;

      for (const cluster of clusters) {
        const clusterId = `cluster-${cluster.representativeId}`;
        if (stopRemainingClusters) {
          result.clustersSkipped++;
          result.errors.push({
            clusterId,
            error: 'deferred:run_stopped_after_quota'
          });
          continue;
        }
        try {
          const episodes: EpisodicCandidateRow[] = cluster.episodicIds
            .map(id => byId.get(id))
            .filter((e): e is EpisodicCandidateRow => e != null);

          if (episodes.length < this.clustering.getMinClusterSize()) {
            result.clustersSkipped++;
            continue;
          }

          if (consolidationMode === 'link') {
            await this.processLinkCluster(cluster, result);
            continue;
          }

          const sendableEpisodes = splitOutbound(this.db, episodes).sendable;
          if (sendableEpisodes.length < episodes.length) {
            // 후보를 고른 뒤에 첨부가 붙었다. 다음 실행이 다시 묶는다
            result.clustersSkipped++;
            continue;
          }

          const quotaStop = await this.processSummarizeCluster(
            cluster,
            clusterId,
            sendableEpisodes,
            result
          );
          if (quotaStop) {
            stopRemainingClusters = true;
            result.stoppedDueToQuota = true;
          }
        } catch (e) {
          result.clustersSkipped++;
          result.errors.push({
            clusterId,
            error: e instanceof Error ? e.message : String(e)
          });
        }
      }

      result.durationMs = Date.now() - started;
      return result;
    } catch (e) {
      runThrew = true;
      result.durationMs = Date.now() - started;
      throw e;
    } finally {
      const outcome: Outcome =
        runThrew || result.errors.length > 0 ? 'failure' : 'success';
      // owner_id 미설정: 시스템 배치로 한 실행에 owner가 섞일 수 있어 이벤트는 전역(집계) 관측용이다.
      this.telemetryService?.record({
        eventType: 'consolidation.performed',
        outcome,
        latencyMs: result.durationMs,
        extraData: {
          consolidation_mode: consolidationMode,
          clusters_found: result.clustersFound,
          clusters_processed: result.clustersProcessed,
          semantics_created: result.semanticsCreated,
          semantics_merged: result.semanticsMerged,
          duration_ms: result.durationMs,
          error_count: result.errors.length
        }
      });
      this.activeRun = null;
      release();
    }
  }

  /**
   * summarize 모드(D): LLM 요약·시맨틱 생성/병합. true 이면 quota 로 남은 클러스터 중단.
   */
  private async processSummarizeCluster(
    cluster: ConsolidationCluster,
    clusterId: string,
    episodes: Array<Outbound<EpisodicCandidateRow>>,
    result: SleepConsolidationRunResult
  ): Promise<boolean> {
    const summary = await this.summarization.summarizeCluster({
      clusterEpisodes: episodes
    });

    if (summary.ok === false) {
      result.clustersSkipped++;
      result.errors.push({
        clusterId,
        error: `deferred:${summary.reason}`
      });
      return summary.reason === 'quota_exceeded';
    }

    const summaryText = summary.content;
    const method = summary.method;

    const mergeTarget = await this.findMergeTarget(clusterId, cluster.ownerId, outboundTextFrom(summaryText, episodes));

    if (mergeTarget) {
      const merged = await this.summarization.summarizeMergeForConsolidation({
        existingSemanticContent: mergeTarget.content,
        clusterEpisodes: episodes
      });
      if (merged.ok && merged.content.trim()) {
        const newOrigin = mergeOriginSourceJson(mergeTarget.originSource, cluster.episodicIds);
        await DatabaseUtils.runTransaction(this.db, async () => {
          this.repo.updateSemanticMemory({
            id: mergeTarget!.id,
            content: merged.content.trim(),
            originSourceJson: newOrigin
          });
          for (const eid of cluster.episodicIds) {
            await this.addRelationIfAbsent(
              mergeTarget!.id,
              eid,
              REL_EXTRACTED_FROM,
              { confidence: 0.75, allowCyclic: true }
            );
            await this.addRelationIfAbsent(
              eid,
              mergeTarget!.id,
              REL_SUPPORTED_BY,
              { confidence: 0.75, allowCyclic: true }
            );
          }
          this.repo.markEpisodicsConsolidated(cluster.episodicIds);
        });
        const semanticType: MemoryType = 'semantic';
        const storedEmbM = await this.memoryEmbedding.createAndStoreEmbedding(
          this.db,
          mergeTarget.id,
          merged.content.trim(),
          semanticType
        );
        if (!storedEmbM) {
          result.errors.push({
            clusterId,
            error:
              'Semantic embedding not stored — hybrid vector recall may miss this consolidated memory'
          });
        }
        result.clustersProcessed++;
        result.semanticsMerged++;
        result.episodicsConsolidated += cluster.episodicIds.length;
        return false;
      }
      result.clustersSkipped++;
      const mergeDeferReason = merged.ok === false ? merged.reason : 'empty_response';
      result.errors.push({
        clusterId,
        error: `deferred:${mergeDeferReason}`
      });
      return merged.ok === false && merged.reason === 'quota_exceeded';
    }

    const semanticId = newSemanticId();
    const threshold = this.clustering.getSimilarityThreshold();
    const originSource = {
      tool: SLEEP_CONSOLIDATION_TOOL,
      caller: 'system',
      timestamp: new Date().toISOString(),
      context: {
        source_episodic_ids: cluster.episodicIds,
        cluster_size: cluster.episodicIds.length,
        similarity_threshold: threshold,
        summarization_method: method
      }
    };

    await DatabaseUtils.runTransaction(this.db, async () => {
      this.repo.insertSemanticMemory({
        id: semanticId,
        content: summaryText,
        importance: 0.55,
        originSourceJson: JSON.stringify(originSource),
        ownerId: cluster.ownerId,
        privacyScope: 'private'
      });

      for (const eid of cluster.episodicIds) {
        await this.addRelationIfAbsent(
          semanticId,
          eid,
          REL_EXTRACTED_FROM,
          { confidence: 0.75, allowCyclic: true }
        );
        await this.addRelationIfAbsent(
          eid,
          semanticId,
          REL_SUPPORTED_BY,
          { confidence: 0.75, allowCyclic: true }
        );
      }

      this.repo.markEpisodicsConsolidated(cluster.episodicIds);
    });

    const semanticType: MemoryType = 'semantic';
    const storedEmb = await this.memoryEmbedding.createAndStoreEmbedding(
      this.db,
      semanticId,
      summaryText,
      semanticType
    );
    if (!storedEmb) {
      result.errors.push({
        clusterId,
        error:
          'Semantic embedding not stored — hybrid vector recall may miss this consolidated memory'
      });
    }

    result.clustersProcessed++;
    result.semanticsCreated++;
    result.episodicsConsolidated += cluster.episodicIds.length;
    return false;
  }

  /**
   * #1627 link 모드: 대표 episodic 과 멤버를 REFERENCES 로만 묶고 is_consolidated 만 표시한다.
   */
  private async processLinkCluster(
    cluster: ConsolidationCluster,
    result: SleepConsolidationRunResult
  ): Promise<void> {
    const clusterId = `cluster-${cluster.representativeId}`;
    const repId = cluster.representativeId;
    try {
      await DatabaseUtils.runTransaction(this.db, async () => {
        for (const memberId of cluster.episodicIds) {
          if (memberId === repId) {
            continue;
          }
          await this.addRelationIfAbsent(memberId, repId, REL_REFERENCES, {
            confidence: 0.75,
            allowCyclic: true
          });
        }
        this.repo.markEpisodicsConsolidatedFlagOnly(cluster.episodicIds);
      });
      result.clustersProcessed++;
      result.episodicsConsolidated += cluster.episodicIds.length;
    } catch (e) {
      result.clustersSkipped++;
      result.errors.push({
        clusterId,
        error: e instanceof Error ? e.message : String(e)
      });
    }
  }

  /**
   * #1225: replace the stored vector of template-format candidates with a vector of the
   * label-stripped text, for clustering only. Stored embeddings are not modified.
   * A candidate keeps its stored vector when re-embedding fails or yields another provider
   * or dimension, so clustering never compares vectors from different spaces.
   */
  private async useLabelFreeEmbeddings(
    candidates: Array<{ id: string; content: string }>,
    embMap: Map<string, number[]>,
    provider: string | undefined,
    fullCandidateSet: boolean
  ): Promise<void> {
    const uni = this.memoryEmbedding.getUnifiedEmbeddingService?.();
    if (!uni) {
      return;
    }
    this.loadStoredLabelFreeVectors();
    // owner 나 룩백을 좁힌 실행(관리 화면)은 후보 일부만 보므로 다른 기억의 벡터를 지우지 않는다.
    if (fullCandidateSet) {
      const candidateIds = new Set(candidates.map(c => c.id));
      const gone: string[] = [];
      for (const id of this.labelFreeVectors.keys()) {
        if (!candidateIds.has(id)) {
          this.labelFreeVectors.delete(id);
          gone.push(id);
        }
      }
      this.storeLabelFreeVectors(() => this.labelFreeStore.remove(gone), gone.length > 0);
    }
    // 재기동 직후에는 제공자 이름이 비어 있다. 첫 임베딩 결과가 알려 주는 제공자로 정하고 그 뒤 후보는 같은 제공자만 받는다 (#1795).
    let activeProvider = provider;
    let model = uni.getModelInfo?.().model ?? '';
    const keyOf = (hash: string) => `${activeProvider ?? ''}:${model}:${hash}`;
    const embedded: LabelFreeVectorRow[] = [];
    const noLongerNeeded: string[] = [];
    // 첫 실행이 1~2분 걸려 도중에 재기동해도 만든 벡터가 남게 일정 건수마다 쓴다
    // 쓰기가 실패하면 비우지 않아 다음 저장 때 함께 다시 쓴다
    const flush = (): void => {
      const batch = embedded.slice();
      if (this.storeLabelFreeVectors(() => this.labelFreeStore.save(batch), batch.length > 0)) {
        embedded.splice(0, batch.length);
      }
    };
    for (const candidate of candidates) {
      const stored = embMap.get(candidate.id);
      if (!stored) {
        continue;
      }
      const stripped = stripMemoryTemplateLabels(candidate.content);
      if (stripped === candidate.content || stripped.trim() === '') {
        if (this.labelFreeVectors.delete(candidate.id)) {
          noLongerNeeded.push(candidate.id);
        }
        continue;
      }
      const hash = hashMemoryContent(stripped);
      const kept = this.labelFreeVectors.get(candidate.id);
      if (kept?.key === keyOf(hash) && kept.vector.length === stored.length) {
        embMap.set(candidate.id, kept.vector);
        continue;
      }
      try {
        const res = await uni.generateEmbedding(stripped);
        const vec = res?.embedding;
        if (
          Array.isArray(vec) &&
          vec.length === stored.length &&
          (!activeProvider || res?.provider === activeProvider)
        ) {
          embMap.set(candidate.id, vec as number[]);
          if (!activeProvider && res?.provider) {
            // 기동 직후에는 모델 정보도 기본값이라 제공자와 함께 한 번만 다시 읽고 실행 중에는 고정한다.
            activeProvider = res.provider;
            model = uni.getModelInfo?.().model ?? '';
          }
          // 제공자를 끝내 모르면 다른 공간의 벡터일 수 있다. 이번 실행에만 쓴다.
          if (activeProvider) {
            this.labelFreeVectors.set(candidate.id, { key: keyOf(hash), vector: vec as number[] });
            embedded.push({ id: candidate.id, key: keyOf(hash), vector: vec as number[] });
            if (embedded.length >= LABEL_FREE_FLUSH_EVERY) {
              flush();
            }
          }
        }
      } catch {
        // keep the stored vector
      }
    }
    flush();
    this.storeLabelFreeVectors(() => this.labelFreeStore.remove(noLongerNeeded), noLongerNeeded.length > 0);
  }

  private loadStoredLabelFreeVectors(): void {
    if (this.labelFreeVectorsLoaded) {
      return;
    }
    this.labelFreeVectorsLoaded = true;
    try {
      for (const row of this.labelFreeStore.loadAll()) {
        this.labelFreeVectors.set(row.id, { key: row.key, vector: row.vector });
      }
    } catch (error) {
      mcpLogger.logServer('warn', 'Consolidation: label-free vectors not read, embedding again', {
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }

  /** 쓰기에 성공했으면 true. 쓸 것이 없으면 false */
  private storeLabelFreeVectors(write: () => void, needed: boolean): boolean {
    if (!needed) {
      return false;
    }
    try {
      write();
      return true;
    } catch (error) {
      mcpLogger.logServer('warn', 'Consolidation: label-free vectors not written', {
        error: error instanceof Error ? error.message : String(error)
      });
      return false;
    }
  }

  /**
   * #1225: when a judge is configured, each member must be judged on-topic with its cluster
   * seed (episodicIds[0]). Rejected members stay unconsolidated for a later run; a cluster that
   * falls below the minimum size is dropped. A cluster with an unjudged member waits whole (#1831):
   * consolidating the rest would take its seed out of the candidates, and the member would not be asked again.
   */
  private async verifyClustersWithJudge(
    clusters: ConsolidationCluster[],
    candidates: Array<Outbound<EpisodicCandidateRow>>
  ): Promise<{ clusters: ConsolidationCluster[]; deferredClusters: number }> {
    const judge = this.clusterJudge;
    if (!judge || clusters.length === 0) {
      return { clusters, deferredClusters: 0 };
    }
    const contentById = new Map(candidates.map(c => [c.id, c.content]));
    const pairs: ClusterJudgePair[] = [];
    for (const cluster of clusters) {
      const [seedId, ...memberIds] = cluster.episodicIds;
      for (const memberId of memberIds) {
        pairs.push({ a: contentById.get(seedId!)!, b: contentById.get(memberId)! });
      }
    }
    const scores = await judge.scorePairs(pairs);
    const threshold = getClusterJudgeThreshold();
    const verified: ConsolidationCluster[] = [];
    let deferredClusters = 0;
    let unjudgedMembers = 0;
    let k = 0;
    for (const cluster of clusters) {
      const [seedId, ...memberIds] = cluster.episodicIds;
      const kept = [seedId!];
      let unjudged = 0;
      for (const memberId of memberIds) {
        const judged = scores[k++];
        const score = judged?.score;
        const accepted = typeof score === 'number' && score >= threshold;
        if (!Number.isFinite(score)) {
          unjudged++;
        }
        if (accepted) {
          kept.push(memberId);
        }
        mcpLogger.logServer('info', 'Consolidation judge: cluster member', {
          seedId,
          memberId,
          score: Number.isFinite(score) ? score : null,
          accepted,
          cacheHit: judged?.cacheHit ?? false
        });
      }
      if (unjudged > 0) {
        deferredClusters++;
        unjudgedMembers += unjudged;
        continue;
      }
      if (kept.length < this.clustering.getMinClusterSize()) {
        continue;
      }
      verified.push(
        kept.length === cluster.episodicIds.length
          ? cluster
          : {
              ...cluster,
              episodicIds: kept,
              representativeId: kept.includes(cluster.representativeId) ? cluster.representativeId : seedId!
            }
      );
    }
    if (deferredClusters > 0) {
      mcpLogger.logServer('warn', 'Consolidation judge: clusters deferred', { deferredClusters, unjudgedMembers });
    }
    return { clusters: verified, deferredClusters };
  }

  /**
   * #1231: an existing relation (e.g. left by an earlier merge) is not a failure; any other
   * error still aborts the cluster's transaction.
   */
  private async addRelationIfAbsent(
    sourceId: string,
    targetId: string,
    relationType: RelationType,
    options: AddRelationOptions
  ): Promise<void> {
    try {
      await this.relationGraph.addRelation(sourceId, targetId, relationType, options);
    } catch (error) {
      if (error instanceof Error && error.name === 'DuplicateRelationError') {
        return;
      }
      throw error;
    }
  }
}
