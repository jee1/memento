/**
 * MCP Tools 공통 타입 정의
 */

import { z } from 'zod';
import type Database from 'better-sqlite3';
import type { SearchEngine } from '../domains/search/algorithms/search-engine.js';
import type { HybridSearchEngine } from '../domains/search/algorithms/hybrid-search-engine.js';
import type { MemoryEmbeddingService } from '../domains/embedding/services/memory-embedding-service.js';
import type { ForgettingPolicyService } from '../domains/forgetting/services/forgetting-policy-service.js';
import type { ErrorLoggingService } from '../domains/monitoring/services/error-logging-service.js';
import type { AnchorManager } from '../domains/anchor/services/anchor/anchor-manager.js';
import type { RelationGraphPort } from '../domains/relation/ports/relation-graph.port.js';
import type { RepositoryProvider } from '../shared/ports/repository-provider.port.js';
import type { VectorSearchEngine } from '../domains/search/algorithms/vector-search-engine.js';
import type { FailureDetector } from '../domains/monitoring/services/failure-detector.js';
import type { IBatchScheduler } from '../shared/interfaces/batch-scheduler.interface.js';
import type { IDatabaseOptimizer } from '../shared/interfaces/database-optimizer.interface.js';
import type { IReflexionWorker } from '../shared/interfaces/reflexion-worker.interface.js';
import type { MetaMemoryService } from '../domains/memory/introspection/meta-memory-service.js';
import type { IntrospectionScanCache } from '../domains/memory/introspection/introspection-scan-cache.js';
import { getPerformanceMonitor } from '../domains/monitoring/services/performance-monitor.js';
import type { TelemetryService } from '../domains/telemetry/services/telemetry-service.js';
import type { SearchCaller } from '../shared/types/search.types.js';

export interface ToolDefinition {
  name: string;
  description: string;
  // 하위 호환성을 위해 JSON Schema 형식도 허용
  // 향후 모든 도구를 Zod 스키마로 마이그레이션 예정
  inputSchema: z.ZodTypeAny | Record<string, unknown>;
  handler: ToolHandler;
  /** 이 호출의 실행 상한(ms). 없거나 undefined 를 내면 등록부의 공통 상한이다 */
  executionLimitMs?: (params: unknown) => number | undefined;
}

/**
 * MCP 도구 실행 컨텍스트
 * 
 * 모든 서비스는 optional로 정의되어 있어 하위 호환성을 보장합니다.
 * 부트스트랩 함수를 통해 초기화된 서비스들이 포함됩니다.
 */
export interface ToolContext {
  /** 데이터베이스 인스턴스 */
  db: Database.Database;
  /** 다중 에이전트 시 현재 에이전트/소유자 식별자 (미설정 시 remember/recall 기본값 사용) */
  agentId?: string;
  /** API 토큰에 묶인 agent. 헤더·env 로 정한 agentId 는 자기신고라 owner 경계에 쓰지 않는다 (tools/caller-scope.ts) */
  boundAgentId?: string;
  /** HTTP 요청 헤더 X-Memento-Project-Id 로 받은 기본 프로젝트 식별자 — remember 신규 저장 시 project_id 미지정이면 사용 (#1270) */
  projectId?: string;
  /** API 토큰에 묶인 project. 헤더로 정한 projectId 와 달리 신뢰할 수 있다 (tools/caller-scope.ts, #1094) */
  boundProjectId?: string;
  /** 검색을 부른 쪽. 허용 목록 값만 들어온다. 검색 결과와 순위에는 쓰지 않고 telemetry 표시에만 쓴다 (#1910) */
  caller?: SearchCaller;
  /** 호출자 스코프가 기억 본문을 읽어도 되는가. false 면 쓰기 도구는 응답에 다른 기억의 본문을 싣지 않는다 (#1920). 없으면 읽기 제한이 없는 호출(스코프 없는 토큰, stdio)이다 */
  canReadMemories?: boolean;
  /** 호출자가 이 기계의 파일을 여는가(stdio). true 일 때만 첨부 복사본의 절대 경로를 싣는다 (#1937). 없으면 내려받기 주소를 싣는다 */
  localFiles?: boolean;
  /** Memori Attribution: 프로세스(에이전트/프로그램) 식별자 (Issue #87) */
  processId?: string;
  /** Memori Attribution: 세션(작업 흐름) 식별자 (Issue #87) */
  sessionId?: string;
  services: {
    /** 기본 텍스트 검색 엔진 */
    searchEngine?: SearchEngine;
    /** 하이브리드 검색 엔진 (텍스트 + 벡터) */
    hybridSearchEngine?: HybridSearchEngine;
    /** 벡터 검색 엔진 (context 미제공 시 getVectorSearchEngine() fallback) */
    vectorSearchEngine?: VectorSearchEngine;
    /** 메모리 임베딩 서비스 */
    embeddingService?: MemoryEmbeddingService;
    /** 망각 정책 서비스 */
    forgettingPolicyService?: ForgettingPolicyService;
    /** 성능 모니터링 서비스 (싱글톤) */
    performanceMonitor?: ReturnType<typeof getPerformanceMonitor>;
    /** 데이터베이스 최적화 서비스 */
    databaseOptimizer?: IDatabaseOptimizer;
    /** 에러 로깅 서비스 */
    errorLoggingService?: ErrorLoggingService;
    /** 앵커 관리자 서비스 */
    anchorManager?: AnchorManager;
    /** 관계 그래프 서비스 */
    relationGraph?: RelationGraphPort;
    /** 저장소 port (#1328). 이 값을 쓰는 도구는 없으면 바로 실패한다 */
    repositories?: RepositoryProvider;
    /** 실패 감지 서비스 (Phase 2) */
    failureDetector?: FailureDetector;
    /** Reflexion Worker 서비스 (Phase 2) */
    reflexionWorker?: IReflexionWorker;
    /** 메타 메모리 통계 서비스 */
    metaMemoryService?: MetaMemoryService;
    /** 배치 스케줄러 (consolidation 등 비동기 작업 등록, context 미제공 시 사용 불가) */
    batchScheduler?: IBatchScheduler;
    /** Issue #21 Phase B: 인트로스펙션 스캔 결과 캐시 */
    introspectionScanCache?: IntrospectionScanCache;
    /** 006: MCP 도구 텔레메트리 (fire-and-forget) */
    telemetryService?: TelemetryService;
    /** 받아쓰기 일꾼(#1937 단계 4). 있을 때만 remember 가 소리 첨부를 받는다. 도구 계약이 도메인 기동 모듈을 부르지 않게 쓰는 모양만 적는다 */
    attachmentTranscription?: { wake(): void; stop(): Promise<void> } | null;
    /** 그림 설명 일꾼 손잡이(#1937 단계 9). 없으면 그림 설명 작업을 만들지 않는다 */
    attachmentDescription?: { wake(): void; stop(): Promise<void> } | null;
  };
}

export type ToolHandler = (params: unknown, context: ToolContext) => Promise<ToolResult>;

export interface ToolResult {
  content: Array<{
    type: 'text';
    text: string;
  }>;
  [key: string]: unknown; // 추가 필드들을 허용 (Record<string, unknown>과 동일)
}

/**
 * 공통 스키마 정의
 */
export const CommonSchemas = {
  MemoryId: z.string().min(1, 'Memory ID cannot be empty'),
  Content: z.string().min(1, 'Content cannot be empty').optional(), // optional로 변경
  Query: z.string().min(1, 'Query cannot be empty'),
  MemoryType: z.enum(['working', 'episodic', 'semantic', 'procedural', 'core', 'vault']),
  PrivacyScope: z.enum(['private', 'team', 'public']),
  Importance: z.number().min(0).max(1),
  Limit: z.number().min(1).max(50).default(10),
  Tags: z.array(z.string()).optional(),
  Source: z.string().optional(),
  HardDelete: z.boolean().default(false),
  DryRun: z.boolean().default(false).optional(),
  Analyze: z.boolean().default(false).optional(),
  CreateIndexes: z.boolean().default(false).optional(),
  // Core Memory / Knowledge Vault용 필드
  Key: z.string().min(1, 'Key cannot be empty'),
  Value: z.string().min(1, 'Value cannot be empty'),
  AlwaysLoad: z.boolean().default(false).optional(),
  Immutable: z.boolean().default(true).optional(),
  // Procedural Memory용 필드
  TaskGoal: z.string().optional(),
  Steps: z.string().optional(), // JSON 배열 문자열
  ReflectionNotes: z.string().nullable().optional(), // JSON 객체 문자열 (null 허용)
  // Procedural Memory Enhancement (v7.0) 필드
  WorkflowName: z.string().optional(),
  SkillName: z.string().optional(),
  TriggerConditions: z.string().optional(), // JSON 객체 문자열
  UpdateMode: z.enum(['replace', 'incremental', 'versioned']).optional(),
  // AriGraph Pipeline 필드
};
