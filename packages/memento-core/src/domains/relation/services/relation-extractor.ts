/**
 * 관계 추출 메인 서비스
 * 하이브리드 방식으로 관계를 추출합니다 (규칙 기반 → LLM fallback)
 * 
 * 추출 전략:
 * 1. 규칙 기반 추출 시도 (빠르고 비용 효율적)
 * 2. 규칙 기반 결과가 없거나 신뢰도가 낮으면 LLM fallback
 * 3. 타입별 관계 유형 필터링 적용
 */

import type {
  RelationCandidate,
  RelationType,
  IRelationExtractor,
  ExtractOptions
} from '../../../shared/types/relation.js';
import { isApplicableRelationType, MEMORY_TYPE_RELATION_MAP } from '../../../shared/types/relation.js';
import type { MemoryType, MemoryItem } from '../../../shared/types/memory.types.js';
import { mementoConfig } from '../../../shared/config/index.js';
import { resolveRelationExtractionSeat } from '../../../shared/config/relation-extraction-seat.js';
import { SystemOneClient } from '../../../shared/services/typesafe/system-one-client.js';
import { RuleBasedRelationExtractor } from './rule-based-relation-extractor.js';
import { LLMBasedRelationExtractor } from './llm-based-relation-extractor.js';
import { JevRelationJudge, RELATION_JEV_TIMEOUT_MS } from './jev-relation-judge.js';
import { UnifiedEmbeddingService } from '../../embedding/index.js';
import type { ICacheService } from '../../../shared/interfaces/cache.interface.js';
import { type Outbound, type OutboundFilter, outboundRelationInput } from '../../../shared/utils/attachment-egress.js';
import { logger } from '../../../shared/utils/logger.js';
import { CacheKeyGenerator } from '../../../shared/utils/cache-key-generator.js';
import { CONFIDENCE, LIMITS, CACHE } from '../../../shared/constants/relation-constants.js';
import { RelationCache } from './relation-cache.js';
import { runWithLlmUsageLogicalContext } from '../../../shared/services/llm-usage/llm-usage-logical-context.js';
import { recordLlmUsageLogicalFinal } from '../../../shared/services/llm-usage/llm-usage-recorder.js';

/** outbound 는 모델에 보내도 되는 기억만 고른다(outboundFilter(db)). 빠뜨리면 첨부 글이 나가서 필수다 (#1937) */
export type RelationExtractOptions = ExtractOptions & { outbound: OutboundFilter };

/**
 * 관계 추출 메인 서비스
 */
export class RelationExtractor implements IRelationExtractor {
  private readonly ruleExtractor: RuleBasedRelationExtractor;
  private readonly llmExtractor: LLMBasedRelationExtractor;
  private readonly cache: ICacheService<RelationCandidate[]>;

  constructor(
    ruleExtractor?: RuleBasedRelationExtractor,
    llmExtractor?: LLMBasedRelationExtractor,
    cache?: ICacheService<RelationCandidate[]>,
  ) {
    this.ruleExtractor = ruleExtractor ?? new RuleBasedRelationExtractor();
    this.llmExtractor = llmExtractor ?? new LLMBasedRelationExtractor();
    // 캐시: 1000개 항목, 7일 TTL
    this.cache = cache ?? new RelationCache<RelationCandidate[]>(CACHE.EXTRACTION_SIZE, CACHE.EXTRACTION_TTL_MS);
  }

  /**
   * 새로운 기억과 기존 기억들 간의 관계를 추출합니다.
   * 하이브리드 방식: 규칙 기반 먼저 시도, 실패 시 LLM fallback
   * 
   * @param newMemory 새로운 기억
   * @param existingMemories 기존 기억 목록
   * @param options 추출 옵션
   * @returns 관계 후보 목록
   */
  async extractRelations(
    newMemory: MemoryItem,
    existingMemories: MemoryItem[],
    options: RelationExtractOptions
  ): Promise<RelationCandidate[]> {
    if (existingMemories.length === 0) {
      return [];
    }

    const method = options.method ?? 'hybrid';
    const minConfidence = options.minConfidence ?? CONFIDENCE.MIN_RULE_BASED;
    const immediate = options.immediate ?? false;
    const typesafeSeat = resolveRelationExtractionSeat({
      llmProvider: mementoConfig.llmProvider,
      relationExtractionOverride: mementoConfig.relationExtractionOverride,
    }).kind === 'typesafe';

    // 타입별 관계 유형 필터링
    const applicableTypes = this.getApplicableRelationTypes(newMemory.type, options.relationTypes);

    if (applicableTypes.length === 0) {
      return [];
    }

    // 캐시 키는 엔진을 포함하지 않는다. typesafe(jev 모델) 결과는 넣지 않는다.
    if (immediate && !typesafeSeat) {
      const cacheKey = this.generateCacheKey(newMemory.id, existingMemories.map(m => m.id), options);
      const cached = this.cache.get(cacheKey);
      if (cached) {
        logger.debug('관계 추출 캐시 히트', { cacheKey });
        return cached;
      }
    }

    // 관계 유형 필터링이 포함된 옵션 생성
    // MiniLM 기반 후보 필터링을 위해 candidateLimit 기본값 설정
    const extractOptions: ExtractOptions = {
      ...options,
      relationTypes: applicableTypes,
      candidateLimit: options.candidateLimit ?? LIMITS.LLM_CANDIDATE_DEFAULT // MiniLM 필터링을 위한 기본값
    };

    // 추출 방법에 따라 분기
    if (method === 'rule') {
      return await this.ruleExtractor.extractRelations(newMemory, existingMemories, extractOptions);
    }

    // 규칙 추출은 이 프로세스 안에서만 돌아 모든 기억을 보고, 모델은 첨부 글을 뺀 것만 본다 (#1937)
    if (method === 'llm') {
      const input = outboundRelationInput(options.outbound, newMemory, existingMemories);
      if (!input) {
        return [];
      }
      const jev = await this.jevArm(input.source, input.existing);
      if (jev.seated) {
        return jev.ok ? jev.candidates : [];
      }
      // LLM만 사용하는 경우, LLM이 사용 가능한지 확인 (초기화 완료까지 대기)
      if (!(await this.llmExtractor.isAvailableAsync())) {
        throw new Error('LLM 서비스가 사용 불가능합니다. 규칙 기반 추출을 사용하거나 API 키를 설정해주세요.');
      }
      return await this.llmExtractor.extractRelations(input.source, input.existing, extractOptions);
    }

    // hybrid 방식: 규칙 기반 먼저 시도
    const ruleCandidates = await this.ruleExtractor.extractRelations(
      newMemory,
      existingMemories,
      extractOptions
    );

    // 규칙 기반 결과 평가
    const hasHighConfidenceResults = ruleCandidates.some(c => c.confidence >= minConfidence);
    const hasAnyResults = ruleCandidates.length > 0;

    // 규칙 기반 결과가 충분하면 반환
    if (hasHighConfidenceResults) {
      logger.info('규칙 기반 추출 성공', { 
        relationCount: ruleCandidates.length,
        memoryId: newMemory.id 
      });
      const filtered = ruleCandidates.filter(c => c.confidence >= minConfidence);
      
      // 캐시 저장 (즉시 처리인 경우에만)
      if (immediate) {
        const cacheKey = this.generateCacheKey(newMemory.id, existingMemories.map(m => m.id), options);
        this.cache.set(cacheKey, filtered);
      }
      
      return filtered;
    }

    // 규칙 기반 결과가 없거나 신뢰도가 낮으면 모델 폴백
    if (!hasAnyResults || !hasHighConfidenceResults) {
      const input = outboundRelationInput(options.outbound, newMemory, existingMemories);
      if (!input) {
        return ruleCandidates;
      }
      const jev = await this.jevArm(input.source, input.existing);
      if (jev.seated) {
        if (jev.ok === false) {
          logger.info('Jev 관계 추출 실패, 규칙 기반 결과 반환', {
            memoryId: newMemory.id,
            reason: jev.reason,
          });
          return ruleCandidates;
        }
        return this.mergeCandidates(ruleCandidates, jev.candidates)
          .filter(candidate => candidate.confidence >= minConfidence);
      }

      // LLM이 사용 가능한지 확인 (진행 중인 초기화 완료까지 대기)
      if (!(await this.llmExtractor.isAvailableAsync())) {
        // 사유는 중립값이다. 초기화가 끝났는데도 프로바이더가 없다는 것만 알 수 있고,
        // 그 원인(키 부재 / 연결 실패)은 LLMClientInitializer 가 warning 으로 흡수하므로
        // 여기서는 알 수 없다. 구체적 원인은 'LLM 초기화 경고' 로그가 남긴다.
        logger.info('LLM 서비스가 사용 불가능하여 규칙 기반 결과 반환', {
          memoryId: newMemory.id,
          reason: 'llm_unavailable'
        });
        return ruleCandidates;
      }

      logger.info('규칙 기반 결과 부족, LLM fallback 시도', { 
        ruleCandidateCount: ruleCandidates.length,
        memoryId: newMemory.id 
      });
      
      try {
        const llmCandidates = await this.llmExtractor.extractRelations(
          input.source,
          input.existing,
          extractOptions
        );

        // LLM 결과와 규칙 기반 결과 병합 (중복 제거)
        const mergedCandidates = this.mergeCandidates(ruleCandidates, llmCandidates);
        const filtered = mergedCandidates.filter(c => c.confidence >= minConfidence);
        
        logger.info('LLM fallback 완료', { 
          totalRelations: filtered.length,
          memoryId: newMemory.id 
        });
        
        // 캐시 저장 (즉시 처리인 경우에만)
        if (immediate) {
          const cacheKey = this.generateCacheKey(newMemory.id, existingMemories.map(m => m.id), options);
          this.cache.set(cacheKey, filtered);
        }
        
        return filtered;
      } catch (error) {
        logger.error('LLM fallback 실패, 규칙 기반 결과 반환', {
          error: error instanceof Error ? error.message : String(error),
          memoryId: newMemory.id,
          reason: 'llm_call_failed'
        });
        return ruleCandidates;
      }
    }

    return ruleCandidates;
  }

  /**
   * Model arms only. A typesafe seat never calls chat availability or determineLlmProvider.
   * `seated: false` means the caller should keep the chat path.
   */
  private async jevArm(
    source: Outbound<MemoryItem>,
    existing: ReadonlyArray<Outbound<MemoryItem>>,
  ): Promise<
    | { readonly seated: false }
    | { readonly seated: true; readonly ok: true; readonly candidates: RelationCandidate[] }
    | { readonly seated: true; readonly ok: false; readonly reason: string }
  > {
    const seat = resolveRelationExtractionSeat({
      llmProvider: mementoConfig.llmProvider,
      relationExtractionOverride: mementoConfig.relationExtractionOverride,
    });
    if (seat.kind !== 'typesafe') {
      return { seated: false };
    }
    const apiKey = mementoConfig.typesafeApiKey?.trim();
    if (!apiKey) {
      return { seated: true, ok: false, reason: 'unavailable' };
    }
    const model = mementoConfig.typesafeModel ?? 'jev-latest';
    return runWithLlmUsageLogicalContext('relation_extraction', null, async () => {
      const judged = await new JevRelationJudge(
        new SystemOneClient({
          apiKey,
          model: mementoConfig.typesafeModel,
          timeoutMs: RELATION_JEV_TIMEOUT_MS,
        }),
        new UnifiedEmbeddingService(),
        model,
      ).judge(source, existing);
      if (judged.ok === false) {
        recordLlmUsageLogicalFinal({
          finalPath: 'deferred',
          finalReason: judged.reason,
          provider: 'typesafe',
          model,
        });
        return { seated: true, ok: false, reason: judged.reason };
      }
      recordLlmUsageLogicalFinal({
        finalPath: 'llm',
        provider: 'typesafe',
        model,
      });
      return { seated: true, ok: true, candidates: [...judged.candidates] };
    });
  }

  /**
   * 기억 타입에 적용 가능한 관계 유형을 반환합니다.
   * 
   * @param memoryType 기억 타입
   * @param requestedTypes 요청된 관계 유형 (없으면 모든 적용 가능한 타입 반환)
   * @returns 적용 가능한 관계 유형 목록
   */
  private getApplicableRelationTypes(
    memoryType: MemoryType,
    requestedTypes?: RelationType[]
  ): RelationType[] {
    const defaultTypes = MEMORY_TYPE_RELATION_MAP[memoryType];

    if (!requestedTypes) {
      return defaultTypes;
    }

    // 요청된 타입 중에서 적용 가능한 타입만 필터링
    return requestedTypes.filter(type => isApplicableRelationType(memoryType, type));
  }

  /**
   * 규칙 기반 결과와 LLM 결과를 병합합니다.
   * 동일한 관계 (source_id, target_id, relation_type이 동일)는 중복 제거하고,
   * 신뢰도가 높은 것을 우선합니다.
   * 
   * @param ruleCandidates 규칙 기반 결과
   * @param llmCandidates LLM 결과
   * @returns 병합된 결과
   */
  private mergeCandidates(
    ruleCandidates: RelationCandidate[],
    llmCandidates: RelationCandidate[]
  ): RelationCandidate[] {
    const merged = new Map<string, RelationCandidate>();

    // 규칙 기반 결과 추가
    for (const candidate of ruleCandidates) {
      const key = `${candidate.source_id}:${candidate.target_id}:${candidate.relation_type}`;
      merged.set(key, candidate);
    }

    // LLM 결과 추가 (중복이면 신뢰도가 높은 것으로 교체)
    for (const candidate of llmCandidates) {
      const key = `${candidate.source_id}:${candidate.target_id}:${candidate.relation_type}`;
      const existing = merged.get(key);

      if (!existing || candidate.confidence > existing.confidence) {
        merged.set(key, candidate);
      }
    }

    // 신뢰도 내림차순 정렬
    return Array.from(merged.values()).sort((a, b) => b.confidence - a.confidence);
  }

  /**
   * 캐시 키 생성
   * 공통 유틸리티를 사용하여 일관된 캐시 키를 생성합니다.
   * 
   * @param newMemoryId 새로운 기억 ID
   * @param existingMemoryIds 기존 기억 ID 목록
   * @param options 추출 옵션
   * @returns 캐시 키
   */
  private generateCacheKey(
    newMemoryId: string,
    existingMemoryIds: string[],
    options?: ExtractOptions
  ): string {
    return CacheKeyGenerator.generateRelationExtractionKey(newMemoryId, existingMemoryIds, {
      method: options?.method,
      minConfidence: options?.minConfidence,
      candidateLimit: options?.candidateLimit,
      relationTypes: options?.relationTypes,
      immediate: options?.immediate
    });
  }

  /**
   * 배치 관계 추출 (여러 기억을 묶어서 처리)
   * 비동기 배치 처리로 성능 최적화
   * 
   * @param newMemories 새로운 기억 목록
   * @param existingMemories 기존 기억 목록
   * @param options 추출 옵션 (batchSize 포함 가능)
   * @returns 각 새로운 기억별 관계 후보 맵
   */
  async extractRelationsBatch(
    newMemories: MemoryItem[],
    existingMemories: MemoryItem[],
    options: RelationExtractOptions & { batchSize?: number }
  ): Promise<Map<string, RelationCandidate[]>> {
    const results = new Map<string, RelationCandidate[]>();
    // 배치 크기를 옵션에서 가져오거나, 환경 변수에서 가져오거나, 기본값 사용
    const batchSize = options.batchSize ?? 
      (process.env.RELATION_EXTRACT_BATCH_SIZE ? parseInt(process.env.RELATION_EXTRACT_BATCH_SIZE, 10) : LIMITS.BATCH_SIZE_DEFAULT);
    const batches: MemoryItem[][] = [];

    // 배치로 나누기
    for (let i = 0; i < newMemories.length; i += batchSize) {
      batches.push(newMemories.slice(i, i + batchSize));
    }

    // 각 배치 처리 (병렬 처리)
    for (const batch of batches) {
      const promises = batch.map(memory =>
        this.extractRelations(memory, existingMemories, {
          ...options,
          immediate: true // 배치 처리 시 캐싱 활성화
        })
      );

      const batchResults = await Promise.all(promises);
      
      for (let i = 0; i < batch.length && i < batchResults.length; i++) {
        const memory = batch[i];
        const result = batchResults[i];
        if (memory && result) {
          results.set(memory.id, result);
        }
      }
    }

    return results;
  }
}
