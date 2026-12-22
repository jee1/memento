/**
 * Remember Tool — 백그라운드 증강 파이프라인 (remember-tool.ts에서 분리, #582).
 *
 * fire-and-forget: 임베딩·인접기억·관계추출을 비동기로 수행.
 * 메모리 저장 성공 여부와 독립적.
 */

import type Database from 'better-sqlite3';
import { DatabaseUtils } from '../../../shared/utils/database.js';
import { mementoConfig } from '../../../shared/config/index.js';
import { outboundFilter } from '../../../shared/utils/attachment-egress.js';
import { extractForRemember } from '../../relation/index.js';
import type { RelationCandidate } from '../../../shared/types/relation.js';
import type { ToolContext } from '../../../tools/types.js';
import type { RememberToolHost } from './remember-tool-host.js';
import { getExistingMemoriesForRelationExtraction, getMemoryById } from './remember-tool-db-helpers.js';

/** 뒤처리가 쓰는 서비스. 받아쓰기 일꾼은 ToolContext 없이 서버 서비스에서 이것만 넘긴다(#1937 단계 4) */
export type AugmentationServices = Pick<ToolContext['services'], 'embeddingService' | 'relationGraph'>;
export type AugmentationLog = Pick<RememberToolHost, 'logInfo' | 'logWarning'>;

export interface AugmentationParams {
  dbRef: Database.Database;
  savedMemoryId: string;
  savedMemoryType: string;
  content: string;
  importance: number;
}

async function checkDbConnection(dbRef: Database.Database): Promise<boolean> {
  try {
    await new Promise<void>((resolve, reject) => {
      try { DatabaseUtils.get(dbRef, 'SELECT 1'); resolve(); }
      catch (error) { reject(error); }
    });
    return true;
  } catch {
    return false;
  }
}

async function runEmbeddingAndNeighbors(
  params: AugmentationParams,
  services: AugmentationServices,
  host: AugmentationLog
): Promise<void> {
  const { dbRef, savedMemoryId, savedMemoryType, content } = params;
  const embeddingServiceRef = services.embeddingService;

  if (!embeddingServiceRef?.isAvailable()) {
    host.logWarning('임베딩 서비스가 준비되지 않아 주기 재조정 대기열에 남깁니다', { memory_id: savedMemoryId });
    return;
  }

  let embeddingResult = null;
  try {
    embeddingResult = await embeddingServiceRef.createAndStoreEmbedding(dbRef, savedMemoryId, content, savedMemoryType as import('../../../shared/types/memory.types.js').MemoryType);
  } catch (error) {
    host.logWarning(`임베딩 생성 실패 (${savedMemoryId})`, {
      error: error instanceof Error ? error.message : String(error)
    });
  }

  if (!embeddingResult) {
    host.logWarning('임베딩이 생성되지 않아 주기 재조정을 기다립니다', { memory_id: savedMemoryId });
    return;
  }
}

async function persistRelationCandidates(
  candidates: RelationCandidate[],
  services: AugmentationServices,
  host: AugmentationLog,
  savedMemoryId: string
): Promise<void> {
  const relationGraph = services.relationGraph;
  if (!relationGraph) {
    host.logWarning('관계 그래프를 사용할 수 없어 추출된 관계를 저장하지 않습니다', { memory_id: savedMemoryId });
    return;
  }

  try {
    const extractedAt = new Date().toISOString();
    const batchResult = await relationGraph.addRelationsBatch(
      candidates.map(candidate => ({
        source_id: candidate.source_id,
        target_id: candidate.target_id,
        relation_type: candidate.relation_type,
        confidence: candidate.confidence,
        metadata: {
          method: candidate.method,
          evidence: candidate.evidence,
          extracted_at: extractedAt
        }
      }))
    );

    if (batchResult.failedCount > 0) {
      host.logWarning('추출된 관계 중 일부 저장 실패', {
        memory_id: savedMemoryId,
        failed_count: batchResult.failedCount,
        success_count: batchResult.success
      });
    }
  } catch (error) {
    host.logWarning(`추출된 관계 저장 실패 (${savedMemoryId})`, {
      error: error instanceof Error ? error.message : String(error)
    });
  }
}

export async function runRelationExtraction(
  params: AugmentationParams,
  { services }: { services: AugmentationServices },
  host: AugmentationLog
): Promise<void> {
  const { dbRef, savedMemoryId } = params;

  try {
    const dbValid = await checkDbConnection(dbRef);
    if (!dbValid) {
      host.logWarning('데이터베이스 연결이 유효하지 않아 관계 추출을 건너뜁니다', { memory_id: savedMemoryId });
      return;
    }

    const existingMemories = await getExistingMemoriesForRelationExtraction(dbRef, savedMemoryId, 100, host);
    if (existingMemories.length === 0) return;

    const newMemory = await getMemoryById(dbRef, savedMemoryId, host);
    if (!newMemory) return;

    const outcome = await extractForRemember(newMemory, existingMemories, {
      llmProvider: mementoConfig.llmProvider,
      relationExtractionOverride: mementoConfig.relationExtractionOverride,
      typesafeApiKey: mementoConfig.typesafeApiKey,
      typesafeModel: mementoConfig.typesafeModel,
      outbound: outboundFilter(dbRef),
    });

    if (outcome.status === 'unavailable') {
      host.logInfo('관계 추출 건너뜀 (LLM 사용 불가)', { memory_id: savedMemoryId });
      return;
    }
    if (outcome.status === 'withheld') {
      host.logInfo('관계 추출 건너뜀 (첨부 글은 모델에 보내지 않음)', { memory_id: savedMemoryId });
      return;
    }
    if (outcome.status === 'failed') {
      host.logWarning(`관계 추출 실패 (${savedMemoryId})`, { reason: outcome.reason });
      return;
    }
    if (outcome.status === 'none') {
      host.logInfo('관계 추출 완료 (관계 없음)', { memory_id: savedMemoryId });
      return;
    }

    const allowedTargetIds = new Set(existingMemories.map(m => m.id));
    const safeCandidates = outcome.candidates.filter(
      c => c.source_id === savedMemoryId && allowedTargetIds.has(c.target_id)
    );

    if (safeCandidates.length === 0) {
      host.logInfo('관계 추출 완료 (유효한 후보 대상 없음)', { memory_id: savedMemoryId });
      return;
    }

    host.logInfo('관계 추출 완료', {
      memory_id: savedMemoryId,
      relation_count: safeCandidates.length,
      relations: safeCandidates.map(c => ({
        target_id: c.target_id,
        relation_type: c.relation_type,
        confidence: c.confidence,
        method: c.method
      }))
    });

    await persistRelationCandidates([...safeCandidates], services, host, savedMemoryId);
  } catch (error) {
    host.logWarning(`관계 추출 실패 (${savedMemoryId})`, {
      error: error instanceof Error ? error.message : String(error)
    });
  }
}

/** 메모리 저장 후 비동기 증강 파이프라인 시작 (fire-and-forget). */
export function launchBackgroundAugmentation(
  params: AugmentationParams,
  context: ToolContext,
  host: RememberToolHost
): void {
  launchAugmentation(params, context.services, host);
}

/** 서비스만 받는 뒤처리(fire-and-forget). 받아쓴 글로 본문이 바뀐 기억도 이것으로 임베딩과 관계를 다시 만든다 */
export function launchAugmentation(
  params: AugmentationParams,
  services: AugmentationServices,
  host: AugmentationLog
): void {
  const { dbRef, savedMemoryId } = params;

  (async () => {
    try {
      const dbValid = await checkDbConnection(dbRef);
      if (!dbValid) {
        host.logWarning('데이터베이스 연결이 유효하지 않아 백그라운드 작업을 건너뜁니다', { memory_id: savedMemoryId });
        return;
      }

      await runEmbeddingAndNeighbors(params, services, host);
      await runRelationExtraction(params, { services }, host);
    } catch (error) {
      host.logWarning(`백그라운드 작업 실패 (${savedMemoryId})`, {
        error: error instanceof Error ? error.message : String(error)
      });
    }
  })().catch((error) => {
    host.logWarning(`백그라운드 작업 실패 (${savedMemoryId})`, {
      error: error instanceof Error ? error.message : String(error)
    });
  });
}
