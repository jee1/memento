/**
 * RelationExtractor 통합 테스트
 * 하이브리드 관계 추출기의 통합 테스트
 * 
 * 테스트 항목:
 * - 하이브리드 추출 플로우 (규칙 기반 → LLM fallback)
 * - 타입별 필터링 검증
 * - MiniLM 필터링 효과 검증
 * - 캐싱 테스트
 * - 배치 처리 테스트
 */

import { plainOutbound } from '../../../../test/helpers/outbound-test-kit.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { RelationExtractor } from '../relation-extractor.js';
import { RuleBasedRelationExtractor } from '../rule-based-relation-extractor.js';
import { LLMBasedRelationExtractor } from '../llm-based-relation-extractor.js';
import type { MemoryItem } from '../../../shared/types/memory.types.js';
import type { RelationType } from '../../../shared/types/relation.js';
import { UnifiedEmbeddingService } from '../../../embedding/services/unified-embedding-service.js';
import { RelationCache } from '../relation-cache.js';
import { logger } from '../../../../shared/utils/logger.js';
import { mementoConfig } from '../../../../shared/config/index.js';

// OpenAI 모킹
vi.mock('openai', () => {
  const mockCreate = vi.fn();
  return {
    default: vi.fn().mockImplementation(() => ({
      chat: {
        completions: {
          create: mockCreate
        }
      }
    })),
    __mockCreate: mockCreate
  };
});

// GoogleGenAI 모킹
vi.mock('@google/genai', () => {
  const mockGenerateContent = vi.fn();
  return {
    GoogleGenAI: vi.fn().mockImplementation(() => ({
      models: {
        generateContent: mockGenerateContent
      }
    })),
    __mockGenerateContent: mockGenerateContent
  };
});

/**
 * 테스트용 메모리 생성 헬퍼
 */
function createTestMemory(
  id: string,
  content: string,
  type: 'working' | 'episodic' | 'semantic' | 'procedural' = 'episodic',
  embedding?: number[]
): MemoryItem {
  return {
    id,
    type,
    content,
    importance: 0.5,
    privacy_scope: 'private',
    created_at: new Date(),
    pinned: false,
    embedding: embedding || new Array(384).fill(0.1) // MiniLM 기본 차원
  };
}

describe('RelationExtractor', () => {
  let extractor: RelationExtractor;
  let mockRuleExtractor: any;
  let mockLLMExtractor: any;
  let mockEmbeddingService: any;
  let mockCacheService: any;
  let extractWithOpenAISpy: any;

  beforeEach(async () => {
    // RuleBasedRelationExtractor 모킹
    mockRuleExtractor = {
      extractRelations: vi.fn()
    };
    vi.spyOn(RuleBasedRelationExtractor.prototype, 'extractRelations').mockImplementation(
      mockRuleExtractor.extractRelations
    );

    // LLMBasedRelationExtractor 모킹
    mockLLMExtractor = {
      extractRelations: vi.fn(),
      isAvailable: vi.fn().mockReturnValue(true)
    };
    vi.spyOn(LLMBasedRelationExtractor.prototype, 'isAvailable').mockImplementation(
      mockLLMExtractor.isAvailable
    );
    // 비동기 판정은 동기 판정에 위임한다. 기존 케이스가 mockLLMExtractor.isAvailable 로
    // 가용성을 제어하는 의미를 유지하면서, 실제 초기화를 기다리지 않게 한다.
    vi.spyOn(LLMBasedRelationExtractor.prototype, 'isAvailableAsync').mockImplementation(
      async () => mockLLMExtractor.isAvailable()
    );
    vi.spyOn(LLMBasedRelationExtractor.prototype, 'extractRelations').mockImplementation(
      mockLLMExtractor.extractRelations
    );

    // UnifiedEmbeddingService 모킹
    mockEmbeddingService = {
      generateEmbedding: vi.fn()
    };
    vi.spyOn(UnifiedEmbeddingService.prototype, 'generateEmbedding').mockImplementation(
      mockEmbeddingService.generateEmbedding
    );

    // RelationCache 모킹
    mockCacheService = {
      get: vi.fn(),
      set: vi.fn()
    };
    vi.spyOn(RelationCache.prototype, 'get').mockImplementation(mockCacheService.get);
    vi.spyOn(RelationCache.prototype, 'set').mockImplementation(mockCacheService.set);

    extractor = new RelationExtractor();

    // extractWithOpenAI spy 설정 (LLM 호출 테스트용)
    const extractorAny = extractor as any;
    if (extractorAny.llmExtractor) {
      const llmExtractorAny = extractorAny.llmExtractor as any;
      if (llmExtractorAny.extractWithOpenAI) {
        extractWithOpenAISpy = vi.spyOn(llmExtractorAny, 'extractWithOpenAI');
      }
    }
  });

  afterEach(() => {
    // logger spy 등 call-through spy 가 다음 테스트로 새지 않게 한다.
    // 루트 vitest.config.ts 에 restoreMocks 설정이 없다.
    vi.restoreAllMocks();
  });

  describe('하이브리드 추출 플로우', () => {
    it('should use rule-based extraction when results have high confidence', async () => {
      // Given: 규칙 기반 추출이 높은 신뢰도 결과를 반환하는 경우
      const newMemory = createTestMemory('mem1', '정산 시스템에서 세금 계산 로직에 버그가 발생했습니다.', 'episodic');
      const existingMemory = createTestMemory('mem2', '이 버그 때문에 고객 정산 금액이 잘못 계산되어 환불 요청이 발생했습니다.', 'episodic');

      const ruleCandidates = [
        {
          source_id: 'mem1',
          target_id: 'mem2',
          relation_type: 'CAUSES' as RelationType,
          confidence: 0.8,
          method: 'rule' as const,
          evidence: '때문에'
        }
      ];

      mockRuleExtractor.extractRelations.mockResolvedValue(ruleCandidates);

      // When: 하이브리드 방식으로 관계 추출
      const candidates = await extractor.extractRelations(newMemory, [existingMemory], {
        outbound: plainOutbound,
        method: 'hybrid',
        minConfidence: 0.5
      });

      // Then: 규칙 기반 결과가 반환되어야 함
      expect(candidates).toHaveLength(1);
      expect(candidates[0].method).toBe('rule');
      expect(candidates[0].confidence).toBe(0.8);
      // LLM은 호출되지 않아야 함
      expect(mockLLMExtractor.extractRelations).not.toHaveBeenCalled();
    });

    it('should fallback to LLM when rule-based results have low confidence', async () => {
      // Given: 규칙 기반 추출이 낮은 신뢰도 결과를 반환하는 경우
      const newMemory = createTestMemory('mem1', '새로운 기능을 구현했습니다.', 'episodic');
      const existingMemory = createTestMemory('mem2', '기존 기능과 관련이 있을 수 있습니다.', 'episodic');

      const ruleCandidates = [
        {
          source_id: 'mem1',
          target_id: 'mem2',
          relation_type: 'REFERENCES' as RelationType,
          confidence: 0.4, // 낮은 신뢰도
          method: 'rule' as const,
          evidence: '관련'
        }
      ];

      const llmCandidates = [
        {
          source_id: 'mem1',
          target_id: 'mem2',
          relation_type: 'REFERENCES' as RelationType,
          confidence: 0.7,
          method: 'llm' as const,
          evidence: 'LLM 분석 결과'
        }
      ];

      mockRuleExtractor.extractRelations.mockResolvedValue(ruleCandidates);
      mockLLMExtractor.extractRelations.mockResolvedValue(llmCandidates);
      mockEmbeddingService.generateEmbedding.mockResolvedValue({
        embedding: new Array(384).fill(0.1),
        provider: 'minilm'
      });

      // When: 하이브리드 방식으로 관계 추출 (minConfidence 0.5)
      const candidates = await extractor.extractRelations(newMemory, [existingMemory], {
        outbound: plainOutbound,
        method: 'hybrid',
        minConfidence: 0.5
      });

      // Then: LLM fallback이 발생하고 결과가 병합되어야 함
      expect(mockLLMExtractor.extractRelations).toHaveBeenCalled();
      expect(candidates).toHaveLength(1);
      expect(candidates[0].method).toBe('llm');
      expect(candidates[0].confidence).toBe(0.7);
    });

    it('should return rule-based results when LLM is not available', async () => {
      // Given: LLM이 사용 불가능한 경우
      const newMemory = createTestMemory('mem1', '새로운 기능을 구현했습니다.', 'episodic');
      const existingMemory = createTestMemory('mem2', '기존 기능과 관련이 있을 수 있습니다.', 'episodic');

      const ruleCandidates = [
        {
          source_id: 'mem1',
          target_id: 'mem2',
          relation_type: 'REFERENCES' as RelationType,
          confidence: 0.4,
          method: 'rule' as const,
          evidence: '관련'
        }
      ];

      mockRuleExtractor.extractRelations.mockResolvedValue(ruleCandidates);
      mockLLMExtractor.isAvailable.mockReturnValue(false);

      // When: 하이브리드 방식으로 관계 추출
      const candidates = await extractor.extractRelations(newMemory, [existingMemory], {
        outbound: plainOutbound,
        method: 'hybrid',
        minConfidence: 0.5
      });

      // Then: 규칙 기반 결과가 반환되어야 함 (LLM 호출 없음)
      expect(mockLLMExtractor.extractRelations).not.toHaveBeenCalled();
      expect(candidates).toEqual(ruleCandidates);
    });
  });

  describe('타입별 필터링 검증', () => {
    it('should filter relation types for episodic memory', async () => {
      // Given: episodic 타입 기억
      const newMemory = createTestMemory('mem1', '새로운 기능을 구현했습니다.', 'episodic');
      const existingMemory = createTestMemory('mem2', '이후 테스트를 진행했습니다.', 'episodic');

      const ruleCandidates = [
        {
          source_id: 'mem1',
          target_id: 'mem2',
          relation_type: 'FOLLOWS' as RelationType,
          confidence: 0.8,
          method: 'rule' as const,
          evidence: '이후'
        }
      ];

      mockRuleExtractor.extractRelations.mockResolvedValue(ruleCandidates);

      // When: 특정 관계 유형만 요청
      const candidates = await extractor.extractRelations(newMemory, [existingMemory], {
        outbound: plainOutbound,
        relationTypes: ['FOLLOWS', 'CAUSES']
      });

      // Then: 요청된 관계 유형만 포함되어야 함
      expect(mockRuleExtractor.extractRelations).toHaveBeenCalledWith(
        newMemory,
        [existingMemory],
        expect.objectContaining({
          relationTypes: ['FOLLOWS', 'CAUSES']
        })
      );
    });

    it('should filter out inapplicable relation types for semantic memory', async () => {
      // Given: semantic 타입 기억
      const newMemory = createTestMemory('mem1', '사용자 인증 기능을 구현하려고 합니다.', 'semantic');
      const existingMemory = createTestMemory('mem2', 'JWT 토큰 생성 라이브러리가 필요합니다.', 'semantic');

      const ruleCandidates = [
        {
          source_id: 'mem1',
          target_id: 'mem2',
          relation_type: 'DEPENDS_ON' as RelationType,
          confidence: 0.8,
          method: 'rule' as const,
          evidence: '필요'
        }
      ];

      mockRuleExtractor.extractRelations.mockResolvedValue(ruleCandidates);

      // When: semantic에 적용 불가능한 관계 유형 요청 (예: CAUSES)
      const candidates = await extractor.extractRelations(newMemory, [existingMemory], {
        outbound: plainOutbound,
        relationTypes: ['CAUSES', 'DEPENDS_ON'] // CAUSES는 semantic에 적용 불가
      });

      // Then: 적용 가능한 관계 유형만 필터링되어야 함
      expect(mockRuleExtractor.extractRelations).toHaveBeenCalledWith(
        newMemory,
        [existingMemory],
        expect.objectContaining({
          relationTypes: ['DEPENDS_ON'] // CAUSES는 제외됨
        })
      );
    });
  });

  describe('MiniLM 필터링 효과 검증', () => {
    it('should pass candidateLimit option to LLM extractor for MiniLM filtering', async () => {
      // Given: 많은 기존 기억들
      const newMemory = createTestMemory('mem1', '새로운 기능을 구현했습니다.', 'episodic');
      const existingMemories = Array.from({ length: 100 }, (_, i) =>
        createTestMemory(`mem${i + 2}`, `기존 기능 ${i}`, 'episodic')
      );

      mockRuleExtractor.extractRelations.mockResolvedValue([]);
      mockLLMExtractor.extractRelations.mockResolvedValue([]);
      mockEmbeddingService.generateEmbedding.mockResolvedValue({
        embedding: new Array(384).fill(0.1),
        provider: 'minilm'
      });

      // When: candidateLimit 옵션과 함께 관계 추출
      await extractor.extractRelations(newMemory, existingMemories, {
        outbound: plainOutbound,
        candidateLimit: 30
      });

      // Then: candidateLimit이 LLM extractor에 전달되어야 함
      expect(mockLLMExtractor.extractRelations).toHaveBeenCalledWith(
        newMemory,
        expect.any(Array),
        expect.objectContaining({
          candidateLimit: 30
        })
      );
    });

    it('should use default candidateLimit of 30 for MiniLM filtering', async () => {
      // Given: 많은 기존 기억들
      const newMemory = createTestMemory('mem1', '새로운 기능을 구현했습니다.', 'episodic');
      const existingMemories = Array.from({ length: 100 }, (_, i) =>
        createTestMemory(`mem${i + 2}`, `기존 기능 ${i}`, 'episodic')
      );

      mockRuleExtractor.extractRelations.mockResolvedValue([]);
      mockLLMExtractor.extractRelations.mockResolvedValue([]);
      mockEmbeddingService.generateEmbedding.mockResolvedValue({
        embedding: new Array(384).fill(0.1),
        provider: 'minilm'
      });

      // When: candidateLimit 옵션 없이 관계 추출
      await extractor.extractRelations(newMemory, existingMemories, { outbound: plainOutbound });

      // Then: 기본값 30이 사용되어야 함
      expect(mockLLMExtractor.extractRelations).toHaveBeenCalledWith(
        newMemory,
        expect.any(Array),
        expect.objectContaining({
          candidateLimit: 30
        })
      );
    });
  });

  describe('캐싱 테스트', () => {
    it('should cache results when immediate option is true', async () => {
      // Given: 즉시 처리 옵션과 함께 관계 추출
      const newMemory = createTestMemory('mem1', '새로운 기능을 구현했습니다.', 'episodic');
      const existingMemory = createTestMemory('mem2', '기존 기능', 'episodic');

      const ruleCandidates = [
        {
          source_id: 'mem1',
          target_id: 'mem2',
          relation_type: 'REFERENCES' as RelationType,
          confidence: 0.8,
          method: 'rule' as const,
          evidence: '관련'
        }
      ];

      mockRuleExtractor.extractRelations.mockResolvedValue(ruleCandidates);
      mockCacheService.get.mockReturnValue(null);

      // When: immediate 옵션과 함께 관계 추출
      await extractor.extractRelations(newMemory, [existingMemory], {
        outbound: plainOutbound,
        immediate: true
      });

      // Then: 결과가 캐시에 저장되어야 함
      expect(mockCacheService.set).toHaveBeenCalled();
    });

    it('should return cached result when available', async () => {
      // Given: 캐시에 저장된 결과
      const newMemory = createTestMemory('mem1', '새로운 기능을 구현했습니다.', 'episodic');
      const existingMemory = createTestMemory('mem2', '기존 기능', 'episodic');

      const cachedCandidates = [
        {
          source_id: 'mem1',
          target_id: 'mem2',
          relation_type: 'REFERENCES' as RelationType,
          confidence: 0.8,
          method: 'rule' as const,
          evidence: 'Cached'
        }
      ];

      mockCacheService.get.mockReturnValue(cachedCandidates);

      // When: immediate 옵션과 함께 관계 추출
      const candidates = await extractor.extractRelations(newMemory, [existingMemory], {
        outbound: plainOutbound,
        immediate: true
      });

      // Then: 캐시된 결과가 반환되어야 함
      expect(candidates).toEqual(cachedCandidates);
      expect(mockRuleExtractor.extractRelations).not.toHaveBeenCalled();
    });

    it('should not cache when immediate option is false', async () => {
      // Given: 즉시 처리 옵션이 false인 경우
      const newMemory = createTestMemory('mem1', '새로운 기능을 구현했습니다.', 'episodic');
      const existingMemory = createTestMemory('mem2', '기존 기능', 'episodic');

      const ruleCandidates = [
        {
          source_id: 'mem1',
          target_id: 'mem2',
          relation_type: 'REFERENCES' as RelationType,
          confidence: 0.8,
          method: 'rule' as const,
          evidence: '관련'
        }
      ];

      mockRuleExtractor.extractRelations.mockResolvedValue(ruleCandidates);

      // When: immediate 옵션이 false로 관계 추출
      await extractor.extractRelations(newMemory, [existingMemory], {
        outbound: plainOutbound,
        immediate: false
      });

      // Then: 캐시에 저장되지 않아야 함
      expect(mockCacheService.set).not.toHaveBeenCalled();
    });
  });

  describe('배치 처리 테스트', () => {
    it('should process multiple memories in batches', async () => {
      // Given: 여러 새로운 기억들
      const newMemories = Array.from({ length: 25 }, (_, i) =>
        createTestMemory(`mem${i + 1}`, `새로운 기능 ${i}`, 'episodic')
      );
      const existingMemories = [
        createTestMemory('existing1', '기존 기능 1', 'episodic'),
        createTestMemory('existing2', '기존 기능 2', 'episodic')
      ];

      mockRuleExtractor.extractRelations.mockResolvedValue([]);

      // When: 배치 처리로 관계 추출
      const results = await extractor.extractRelationsBatch(newMemories, existingMemories, { outbound: plainOutbound });

      // Then: 모든 기억에 대한 결과가 반환되어야 함
      expect(results.size).toBe(25);
      // 배치 크기 10이므로 최소 3번 호출되어야 함 (25개 / 10 = 3 배치)
      expect(mockRuleExtractor.extractRelations).toHaveBeenCalledTimes(25);
    });

    it('should enable caching for batch processing', async () => {
      // Given: 여러 새로운 기억들
      const newMemories = [
        createTestMemory('mem1', '새로운 기능 1', 'episodic'),
        createTestMemory('mem2', '새로운 기능 2', 'episodic')
      ];
      const existingMemories = [
        createTestMemory('existing1', '기존 기능 1', 'episodic')
      ];

      mockRuleExtractor.extractRelations.mockResolvedValue([]);
      mockCacheService.get.mockReturnValue(null);

      // When: 배치 처리로 관계 추출
      await extractor.extractRelationsBatch(newMemories, existingMemories, { outbound: plainOutbound });

      // Then: 각 기억에 대해 캐싱이 활성화되어야 함 (immediate: true)
      expect(mockRuleExtractor.extractRelations).toHaveBeenCalledWith(
        expect.any(Object),
        existingMemories,
        expect.objectContaining({
          immediate: true
        })
      );
    });
  });

  describe('추출 방법 선택', () => {
    it('should use only rule-based extraction when method is "rule"', async () => {
      // Given: method가 "rule"인 경우
      const newMemory = createTestMemory('mem1', '새로운 기능을 구현했습니다.', 'episodic');
      const existingMemory = createTestMemory('mem2', '기존 기능', 'episodic');

      const ruleCandidates = [
        {
          source_id: 'mem1',
          target_id: 'mem2',
          relation_type: 'REFERENCES' as RelationType,
          confidence: 0.8,
          method: 'rule' as const,
          evidence: '관련'
        }
      ];

      mockRuleExtractor.extractRelations.mockResolvedValue(ruleCandidates);

      // When: method가 "rule"로 설정된 경우
      const candidates = await extractor.extractRelations(newMemory, [existingMemory], {
        outbound: plainOutbound,
        method: 'rule'
      });

      // Then: 규칙 기반만 사용되어야 함
      expect(candidates).toEqual(ruleCandidates);
      expect(mockLLMExtractor.extractRelations).not.toHaveBeenCalled();
    });

    it('should use only LLM extraction when method is "llm"', async () => {
      // Given: method가 "llm"인 경우
      const newMemory = createTestMemory('mem1', '새로운 기능을 구현했습니다.', 'episodic');
      const existingMemory = createTestMemory('mem2', '기존 기능', 'episodic');

      const llmCandidates = [
        {
          source_id: 'mem1',
          target_id: 'mem2',
          relation_type: 'REFERENCES' as RelationType,
          confidence: 0.7,
          method: 'llm' as const,
          evidence: 'LLM 분석'
        }
      ];

      mockLLMExtractor.extractRelations.mockResolvedValue(llmCandidates);
      mockEmbeddingService.generateEmbedding.mockResolvedValue({
        embedding: new Array(384).fill(0.1),
        provider: 'minilm'
      });

      // When: method가 "llm"으로 설정된 경우
      const candidates = await extractor.extractRelations(newMemory, [existingMemory], {
        outbound: plainOutbound,
        method: 'llm'
      });

      // Then: LLM만 사용되어야 함
      expect(candidates).toEqual(llmCandidates);
      expect(mockRuleExtractor.extractRelations).not.toHaveBeenCalled();
    });
  });

  describe('초기화 레이스 (이슈 #819)', () => {
    it('하이브리드 폴백은 초기화 완료를 보장하는 비동기 판정을 사용한다', async () => {
      // Given: 초기화 전 동기 판정은 false — 이것이 #819 의 재현 조건
      const newMemory = createTestMemory('mem1', '새로운 기능을 구현했습니다.', 'episodic');
      const existingMemory = createTestMemory('mem2', '기존 기능', 'episodic');

      const ruleCandidates = [
        {
          source_id: 'mem1',
          target_id: 'mem2',
          relation_type: 'REFERENCES' as RelationType,
          confidence: 0.3,
          method: 'rule' as const,
          evidence: '관련'
        }
      ];
      const llmCandidates = [
        {
          source_id: 'mem1',
          target_id: 'mem2',
          relation_type: 'DERIVED_FROM' as RelationType,
          confidence: 0.9,
          method: 'llm' as const,
          evidence: 'LLM 판단'
        }
      ];

      mockLLMExtractor.isAvailable.mockReturnValue(false);
      const asyncSpy = vi
        .spyOn(LLMBasedRelationExtractor.prototype, 'isAvailableAsync')
        .mockResolvedValue(true);

      mockRuleExtractor.extractRelations.mockResolvedValue(ruleCandidates);
      mockLLMExtractor.extractRelations.mockResolvedValue(llmCandidates);

      // When: 규칙 기반 신뢰도가 낮아 폴백 분기로 들어간다
      const candidates = await extractor.extractRelations(newMemory, [existingMemory], {
        outbound: plainOutbound,
        method: 'hybrid',
        minConfidence: 0.5
      });

      // Then: 비동기 판정을 거쳐 LLM 을 실제로 시도한다
      expect(asyncSpy).toHaveBeenCalled();
      expect(mockLLMExtractor.extractRelations).toHaveBeenCalled();
      expect(candidates.some(c => c.method === 'llm')).toBe(true);
    });

    it('LLM 전용 요청은 초기화 미완을 이유로 실패하지 않는다', async () => {
      const newMemory = createTestMemory('mem1', '새로운 기능을 구현했습니다.', 'episodic');
      const existingMemory = createTestMemory('mem2', '기존 기능', 'episodic');

      const llmCandidates = [
        {
          source_id: 'mem1',
          target_id: 'mem2',
          relation_type: 'DERIVED_FROM' as RelationType,
          confidence: 0.9,
          method: 'llm' as const,
          evidence: 'LLM 판단'
        }
      ];

      // 초기화 전 동기 판정은 false
      mockLLMExtractor.isAvailable.mockReturnValue(false);
      vi.spyOn(LLMBasedRelationExtractor.prototype, 'isAvailableAsync').mockResolvedValue(true);
      mockLLMExtractor.extractRelations.mockResolvedValue(llmCandidates);

      await expect(
        extractor.extractRelations(newMemory, [existingMemory], { method: 'llm', outbound: plainOutbound })
      ).resolves.toEqual(llmCandidates);
    });

    it('초기화 완료 후에도 프로바이더가 없으면 LLM 전용 요청은 명확한 오류를 낸다', async () => {
      const newMemory = createTestMemory('mem1', '새로운 기능을 구현했습니다.', 'episodic');
      const existingMemory = createTestMemory('mem2', '기존 기능', 'episodic');

      vi.spyOn(LLMBasedRelationExtractor.prototype, 'isAvailableAsync').mockResolvedValue(false);

      await expect(
        extractor.extractRelations(newMemory, [existingMemory], { method: 'llm', outbound: plainOutbound })
      ).rejects.toThrow('LLM 서비스가 사용 불가능합니다');
    });

    it('LLM 미가용 폴백 로그에 사유가 남는다', async () => {
      const infoSpy = vi.spyOn(logger, 'info');
      const newMemory = createTestMemory('mem1', '새로운 기능을 구현했습니다.', 'episodic');
      const existingMemory = createTestMemory('mem2', '기존 기능', 'episodic');

      mockRuleExtractor.extractRelations.mockResolvedValue([
        {
          source_id: 'mem1',
          target_id: 'mem2',
          relation_type: 'REFERENCES' as RelationType,
          confidence: 0.3,
          method: 'rule' as const,
          evidence: '관련'
        }
      ]);
      vi.spyOn(LLMBasedRelationExtractor.prototype, 'isAvailableAsync').mockResolvedValue(false);

      await extractor.extractRelations(newMemory, [existingMemory], {
        outbound: plainOutbound,
        method: 'hybrid',
        minConfidence: 0.5
      });

      // 사유는 중립값이다. 이 지점은 초기화가 왜 프로바이더를 못 정했는지 모른다 —
      // LLMClientInitializer 가 키 부재·연결 실패를 모두 warning 으로 흡수하기 때문이다.
      // 구체적 원인은 인접한 'LLM 초기화 경고' 로그가 남긴다.
      expect(infoSpy).toHaveBeenCalledWith(
        'LLM 서비스가 사용 불가능하여 규칙 기반 결과 반환',
        expect.objectContaining({ reason: 'llm_unavailable' })
      );
    });

    it('LLM 호출 실패 폴백 로그에 사유가 남는다', async () => {
      const errorSpy = vi.spyOn(logger, 'error');
      const newMemory = createTestMemory('mem1', '새로운 기능을 구현했습니다.', 'episodic');
      const existingMemory = createTestMemory('mem2', '기존 기능', 'episodic');

      mockRuleExtractor.extractRelations.mockResolvedValue([
        {
          source_id: 'mem1',
          target_id: 'mem2',
          relation_type: 'REFERENCES' as RelationType,
          confidence: 0.3,
          method: 'rule' as const,
          evidence: '관련'
        }
      ]);
      vi.spyOn(LLMBasedRelationExtractor.prototype, 'isAvailableAsync').mockResolvedValue(true);
      mockLLMExtractor.extractRelations.mockRejectedValue(new Error('boom'));

      await extractor.extractRelations(newMemory, [existingMemory], {
        outbound: plainOutbound,
        method: 'hybrid',
        minConfidence: 0.5
      });

      expect(errorSpy).toHaveBeenCalledWith(
        'LLM fallback 실패, 규칙 기반 결과 반환',
        expect.objectContaining({ reason: 'llm_call_failed' })
      );
    });
  });

  describe('typesafe seat on the model arm', () => {
    const saved = {
      override: mementoConfig.relationExtractionOverride,
      apiKey: mementoConfig.typesafeApiKey,
      model: mementoConfig.typesafeModel,
    };
    const originalFetch = globalThis.fetch;

    afterEach(() => {
      mementoConfig.relationExtractionOverride = saved.override;
      mementoConfig.typesafeApiKey = saved.apiKey;
      mementoConfig.typesafeModel = saved.model;
      globalThis.fetch = originalFetch;
    });

    function seatJev(): void {
      mementoConfig.relationExtractionOverride = { kind: 'typesafe' };
      mementoConfig.typesafeApiKey = 'typesafe-key';
      mementoConfig.typesafeModel = 'jev-latest';
      mockLLMExtractor.isAvailable.mockReturnValue(false);
    }

    function answer(body: unknown): Response {
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    it('answers method llm from jev without asking whether chat is available', async () => {
      seatJev();
      const available = vi.spyOn(LLMBasedRelationExtractor.prototype, 'isAvailableAsync');
      globalThis.fetch = vi.fn()
        .mockResolvedValueOnce(answer({ answers: { r0: { noul: 0.9 } } }))
        .mockResolvedValueOnce(answer({ answers: { y0_CAUSES: { noul: 0.8 } } }));
      const source = createTestMemory('mem1', '원인', 'episodic');
      const peer = createTestMemory('mem2', '결과', 'episodic');

      const candidates = await extractor.extractRelations(source, [peer], { method: 'llm', outbound: plainOutbound });

      expect(available).not.toHaveBeenCalled();
      expect(mockLLMExtractor.extractRelations).not.toHaveBeenCalled();
      expect(candidates).toEqual([expect.objectContaining({
        target_id: 'mem2',
        relation_type: 'CAUSES',
        confidence: 0.8,
        method: 'jev',
      })]);
    });

    it('uses jev for the hybrid model fallback when chat is unavailable', async () => {
      seatJev();
      const available = vi.spyOn(LLMBasedRelationExtractor.prototype, 'isAvailableAsync');
      mockRuleExtractor.extractRelations.mockResolvedValue([
        {
          source_id: 'mem1',
          target_id: 'mem2',
          relation_type: 'REFERENCES' as RelationType,
          confidence: 0.3,
          method: 'rule' as const,
          evidence: '관련',
        },
      ]);
      globalThis.fetch = vi.fn()
        .mockResolvedValueOnce(answer({ answers: { r0: { noul: 0.9 } } }))
        .mockResolvedValueOnce(answer({ answers: { y0_FOLLOWS: { noul: 0.7 } } }));

      const candidates = await extractor.extractRelations(
        createTestMemory('mem1', '앞', 'episodic'),
        [createTestMemory('mem2', '뒤', 'episodic')],
        { method: 'hybrid', minConfidence: 0.5, outbound: plainOutbound },
      );

      expect(available).not.toHaveBeenCalled();
      expect(candidates).toEqual([expect.objectContaining({
        relation_type: 'FOLLOWS',
        confidence: 0.7,
        method: 'jev',
      })]);
    });

    it('keeps rule edges when the jev call fails', async () => {
      seatJev();
      const rules = [{
        source_id: 'mem1',
        target_id: 'mem2',
        relation_type: 'REFERENCES' as RelationType,
        confidence: 0.3,
        method: 'rule' as const,
        evidence: '관련',
      }];
      mockRuleExtractor.extractRelations.mockResolvedValue(rules);
      globalThis.fetch = vi.fn().mockRejectedValue(Object.assign(new Error('aborted'), { name: 'AbortError' }));

      const candidates = await extractor.extractRelations(
        createTestMemory('mem1', '앞', 'episodic'),
        [createTestMemory('mem2', '뒤', 'episodic')],
        { method: 'hybrid', minConfidence: 0.5, outbound: plainOutbound },
      );

      expect(candidates).toEqual(rules);
      expect(mockLLMExtractor.extractRelations).not.toHaveBeenCalled();
    });
  });
});
