/**
 * @jee1/memento-client 타입 정의
 * Memento MCP Server와 통신하기 위한 클라이언트 라이브러리 타입들
 */

import type { AttachmentLocation } from './attachment-notes.js';

// ============================================================================
// 기본 타입들
// ============================================================================

// 클라이언트 라이브러리용 타입 (서버의 MemoryTypeRequest와 동일한 값)
export type MemoryType = 'working' | 'episodic' | 'semantic' | 'procedural' | 'core' | 'vault';
export type PrivacyScope = 'private' | 'team' | 'public';

// ============================================================================
// 클라이언트 설정
// ============================================================================

export interface MementoClientOptions {
  /** MCP 서버 URL (기본값: http://localhost:8080) */
  serverUrl?: string;
  /** API 키 (M2+에서 사용) */
  apiKey?: string;
  /** 연결 타임아웃 (밀리초, 기본값: 10000) */
  timeout?: number;
  /** 재시도 횟수 (기본값: 3) */
  retryCount?: number;
  /** 로그 레벨 */
  logLevel?: 'debug' | 'info' | 'warn' | 'error' | 'silent';
}

// ============================================================================
// 기억 관련 타입들
// ============================================================================

export interface MemoryItem {
  id: string;
  content: string;
  type: MemoryType;
  importance: number;
  created_at: string;
  last_accessed?: string;
  pinned: boolean;
  source?: string;
  tags?: string[];
  privacy_scope: PrivacyScope;
  project_id?: string;
  user_id?: string;
  metadata?: Record<string, unknown>;
  /** recall 결과에서 이 기억의 일부 값을 바꾼 새 기억(부분 대체, #1943). 없으면 키도 없다. */
  partially_superseded_by?: { memory_id: string; note: string }[];
  /** 첨부 원본의 위치. 본문을 읽을 수 있고 그 기억을 소유한 호출자에게만 온다 */
  attachments?: AttachmentLocation[];
}

export interface CreateMemoryParams {
  // content는 optional - core/vault일 때는 key/value 사용
  content?: string;
  type?: MemoryType;
  // Core Memory / Knowledge Vault용 필드
  key?: string;
  value?: string;
  always_load?: boolean; // Core Memory용
  immutable?: boolean; // Knowledge Vault용
  // Procedural Memory용 필드
  task_goal?: string;
  steps?: string; // JSON 배열 문자열
  reflection_notes?: string; // JSON 객체 문자열
  // 기존 필드
  tags?: string[];
  importance?: number;
  source?: string;
  privacy_scope?: PrivacyScope;
  project_id?: string;
  metadata?: Record<string, unknown>;
}

export interface UpdateMemoryParams {
  // content는 optional - core/vault일 때는 value 사용
  content?: string;
  type?: MemoryType;
  // Core Memory / Knowledge Vault용 필드
  key?: string;
  value?: string;
  always_load?: boolean; // Core Memory용
  immutable?: boolean; // Knowledge Vault용
  // Procedural Memory용 필드
  task_goal?: string;
  steps?: string; // JSON 배열 문자열
  reflection_notes?: string; // JSON 객체 문자열
  // 기존 필드
  tags?: string[];
  importance?: number;
  source?: string;
  privacy_scope?: PrivacyScope;
  project_id?: string;
  metadata?: Record<string, unknown>;
}

// ============================================================================
// 검색 관련 타입들
// ============================================================================

export interface SearchFilters {
  include_superseded?: boolean;
  id?: string[];
  type?: MemoryType[];
  tags?: string[];
  project_id?: string;
  time_from?: string;
  time_to?: string;
  pinned?: boolean;
}

/**
 * `/tools/recall`에 전달하는 추가 옵션.
 * `score_breakdown`을 받으려면 서버 계약상 `include_metadata`와 `include_score_breakdown`을 모두 켜야 한다.
 */
export interface RecallCallOptions {
  /** Explicit history: includes replaced memories, preserving deletion and scope filters. */
  include_superseded?: boolean;
  include_metadata?: boolean;
  include_score_breakdown?: boolean;
  /** Server recall memory_types filter; type or memory_types is required by the server (#1242). */
  memory_types?: Array<'working' | 'episodic' | 'semantic' | 'procedural'>;
  /** 하이브리드 검색 가중치 (0–1). 서버 `recall` 도구 `vector_weight`와 동일 */
  vector_weight?: number;
  /** 하이브리드 검색 가중치 (0–1). 서버 `recall` 도구 `text_weight`와 동일 */
  text_weight?: number;
  /** 모델이 고르지 않은 자동 검색이면 true. 서버가 첨부에서 읽은 글을 빼고 준다 */
  automatic?: boolean;
}

export interface SearchResult {
  items: MemorySearchResult[];
  total_count: number;
  query_time: number;
  search_type?: string;
  vector_search_available?: boolean;
}

export interface MemorySearchResult {
  id: string;
  content: string;
  type: MemoryType;
  importance: number;
  created_at: string;
  last_accessed?: string;
  pinned: boolean;
  tags?: string[];
  privacy_scope: PrivacyScope;
  score: number;
  recall_reason: string;
  /** `recall` 시 include_metadata·include_score_breakdown이 모두 true일 때만(서버 계약) */
  score_breakdown?: unknown;
}

export interface HybridSearchParams {
  query: string;
  filters?: SearchFilters;
  limit?: number;
  vectorWeight?: number;
  textWeight?: number;
  /** recall과 동일 — score_breakdown을 쓰려면 include_metadata·include_score_breakdown 필요 */
  include_metadata?: boolean;
  include_score_breakdown?: boolean;
  /** 모델이 고르지 않은 자동 검색이면 true. 서버가 첨부에서 읽은 글을 빼고 준다 */
  automatic?: boolean;
}

export interface HybridSearchResult {
  items: HybridSearchItem[];
  total_count: number;
  query_time: number;
  search_type: 'hybrid';
}

export interface HybridSearchItem {
  id: string;
  content: string;
  type: MemoryType;
  importance: number;
  created_at: string;
  last_accessed?: string;
  pinned: boolean;
  tags?: string[];
  privacy_scope: PrivacyScope;
  textScore: number;
  vectorScore: number;
  finalScore: number;
  score: number; // MemorySearchResult와 호환성을 위해 추가
  recall_reason: string;
  score_breakdown?: unknown;
  /** 첨부 원본의 위치. 본문을 읽을 수 있고 그 기억을 소유한 호출자에게만 온다 */
  attachments?: AttachmentLocation[];
}

// ============================================================================
// MCP Tools 응답 타입들
// ============================================================================

export interface RememberResult {
  memory_id: string;
  created_at: string;
  type: string;
  importance: number;
}

export interface PinResult {
  success: boolean;
  memory_id: string;
  pinned: boolean;
}

export interface ForgetResult {
  success: boolean;
  memory_id: string;
  deleted_at: string;
}

export interface LinkResult {
  success: boolean;
  link_id: string;
  source_id: string;
  target_id: string;
  relation_type: string;
  created_at: string;
}

export interface ExportResult {
  success: boolean;
  format: string;
  data: string;
  count: number;
  exported_at: string;
}

export interface FeedbackResult {
  success: boolean;
  memory_id?: string;
  feedback_id?: string;
  helpful?: boolean;
  created_at?: string;
  /** 실패 시 (contracts/mcp-tools.md) */
  error?: string;
}

/**
 * `MementoClient.feedback()` 6번째 인자(FR-002) — `session_id`·`agent_id` 출처 추적.
 * `score_breakdown`만 없고 attribution만 줄 때: `feedback(id, h, comment, score, undefined, options)`.
 */
export interface FeedbackCallOptions {
  session_id?: string;
  agent_id?: string;
}

/** `recordRecallFeedback()` — comment·score·attribution을 한 번에 전달 */
export interface RecordRecallFeedbackOptions extends FeedbackCallOptions {
  comment?: string;
  score?: number;
}

// ============================================================================
// 컨텍스트 주입 관련 타입들
// ============================================================================

export interface ContextInjectionParams {
  query: string;
  token_budget?: number;
  context_type?: 'conversation' | 'task' | 'general';
}

export interface ContextInjectionResult {
  role: 'system';
  content: string;
  metadata: {
    memories_used: number;
    token_count: number;
    search_time: number;
  };
}

// ============================================================================
// Agent integration transport
// ============================================================================

export type AgentEventEnvelopeLike = Record<string, unknown>;

export interface AgentObservationQuery {
  cursor?: string;
  limit?: number;
  event_type?: string;
  status?: string;
  from?: string;
  to?: string;
}

export interface AgentOperationsStatusQuery {
  since?: string;
  limit?: number;
}

export interface AgentProvenanceQuery {
  memory_id?: string;
  observation_id?: string;
  direction?: 'sources' | 'derived' | 'both';
  max_depth?: number;
}

export interface AgentProvenanceLinkInput {
  memory_id: string;
  session_id?: string;
  observation_id?: string;
  derivation_type: string;
}

// ============================================================================
// 에러 타입들
// ============================================================================

export class MementoError extends Error {
  constructor(
    message: string,
    public code: string,
    public statusCode?: number,
    public details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'MementoError';
  }
}

export class ConnectionError extends MementoError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, 'CONNECTION_ERROR', undefined, details);
    this.name = 'ConnectionError';
  }
}

export class AuthenticationError extends MementoError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, 'AUTHENTICATION_ERROR', 401, details);
    this.name = 'AuthenticationError';
  }
}

export class ValidationError extends MementoError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, 'VALIDATION_ERROR', 400, details);
    this.name = 'ValidationError';
  }
}

export class NotFoundError extends MementoError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, 'NOT_FOUND', 404, details);
    this.name = 'NotFoundError';
  }
}

// ============================================================================
// 이벤트 타입들
// ============================================================================

export interface MementoClientEvents {
  'connected': () => void;
  'disconnected': () => void;
  'error': (error: MementoError) => void;
  'memory:created': (memory: MemoryItem) => void;
  'memory:updated': (memory: MemoryItem) => void;
  'memory:deleted': (memoryId: string) => void;
  'memory:pinned': (memoryId: string) => void;
  'memory:unpinned': (memoryId: string) => void;
}

// ============================================================================
// 유틸리티 타입들
// ============================================================================

export interface PaginationParams {
  limit?: number;
  offset?: number;
  cursor?: string;
}

export interface PaginatedResult<T> {
  items: T[];
  total_count: number;
  has_more: boolean;
  next_cursor?: string;
}

export interface HealthCheck {
  status: 'healthy' | 'unhealthy';
  version: string;
  uptime: number;
  database: {
    status: 'connected' | 'disconnected';
    latency?: number;
  };
  search: {
    status: 'available' | 'unavailable';
    embedding_available: boolean;
  };
}
