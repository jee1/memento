/**
 * 메모리·MCP 요청 타입 정의
 */

import type { RelationExtractionOverride } from '../config/relation-extraction-seat.js';
import type { ApiTokenEntry } from './api-token.js';
import type { EmbeddingProvider } from './embedding.types.js';

// 도메인 모델용 타입 (memory_item 테이블용, 변경 없음)
export type MemoryType = 'working' | 'episodic' | 'semantic' | 'procedural';

// 요청 파라미터용 타입 (MCP Tool 파라미터용, 확장)
export type MemoryTypeRequest = MemoryType | 'core' | 'vault';

export type PrivacyScope = 'private' | 'team' | 'public';

/** SQLite에서 지원하는 SQL 파라미터 타입 */
export type SqlParam = string | number | boolean | null | Date;

export interface MemoryItem {
  id: string;
  type: MemoryType;
  content: string;
  importance: number;
  privacy_scope: PrivacyScope;
  created_at: Date;
  last_accessed?: Date;
  pinned: boolean;
  tags?: string[];
  source?: string;
  embedding?: number[];
  origin_source?: string;
  task_goal?: string;
  steps?: string;
  reflection_notes?: string;
  workflow_name?: string;
  skill_name?: string;
  trigger_conditions?: string;
  owner_id?: string | null;
  process_id?: string | null;
  session_id?: string | null;
  project_id?: string | null;
  num_times?: number;
  last_mentioned_at?: Date | string | null;
  source_session_id?: string | null;
  confidence?: number | null;
  /** Sleep consolidation (005): episodic이 통합 처리되었으면 true */
  isConsolidated?: boolean;
}

export type LLMProvider = 'openai' | 'gemini' | 'ollama' | 'anthropic' | 'auto';

export interface MementoConfig {
  dbPath: string;
  serverName: string;
  serverVersion: string;
  port: number;
  embeddingProvider: EmbeddingProvider;
  openaiApiKey: string | undefined;
  openaiModel: string;
  openaiLlmModel: string;
  geminiApiKey: string | undefined;
  geminiModel: string;
  /** Gemini generateContent/chat 전용 (GEMINI_MODEL 임베딩과 분리) */
  geminiLlmModel: string;
  /** #1840: 대체 후보 판정과 절차 추출의 Claude 갈래만 읽는다. */
  anthropicApiKey: string | undefined;
  anthropicLlmModel: string;
  embeddingDimensions: number;
  llmProvider: LLMProvider;
  ollamaBaseUrl: string;
  ollamaModel: string;
  /** 용도별 LLM 모델 override (설정 시 provider default보다 우선) */
  llmModelOverrides: {
    relation_extraction?: string;
    procedural?: string;
    consolidation?: string;
  };
  /** 용도별 LLM provider override (unset 시 llmProvider 사용) */
  llmProviderOverrides: {
    relation_extraction?: LLMProvider;
    procedural?: LLMProvider;
    consolidation?: LLMProvider;
  };
  /**
   * LLM_PROVIDER_RELATION_EXTRACTION 원문.
   * typesafe(옛 값 jev 포함)는 llmProviderOverrides 에 들어가지 않는다.
   */
  relationExtractionOverride: RelationExtractionOverride;
  /**
   * #1095 검색 기각 게이트 provider.
   * 'off' = 게이트 없음(기본, 현행 동작). 'typesafe' = 제공자 TypeSafe(모델 jev).
   * 'ollama' = 향후 내부 모듈 교체 자리 — 아직 구현 없음.
   */
  searchRejectionGate: 'off' | 'typesafe' | 'ollama';
  /** 기각 임계값. 이 값 미만이면 질의를 기각한다 (실수) */
  searchRejectionGateThreshold: number;
  /**
   * #1682 memory_injection 항목 점수 하한 (0~1).
   * 게이트 통과 뒤 top-10 항목 점수가 이 값 미만이면 주입에서 뺀다. 0 이면 필터 끔.
   */
  memoryInjectionItemScoreMin: number;
  /** memory_injection 이 긴 기억을 자를 때 질문 낱말이 많은 문장을 먼저 남긴다. 기본 false */
  memoryInjectionQuerySentences: boolean;
  /** 게이트 호출 타임아웃 (ms) */
  searchRejectionGateTimeoutMs: number;
  /** 게이트에 넘길 후보 본문 최대 길이 (문자) */
  searchRejectionGateDocChars: number;
  /**
   * #1125 게이트가 점수를 하나도 얻지 못했을 때의 정책.
   * 'open'(기본) = 통과. 'closed' = 기각.
   */
  searchRejectionGateOnError: 'open' | 'closed';
  /** 제공자 TypeSafe API 키 (searchRejectionGate='typesafe' 일 때 필요) */
  typesafeApiKey: string | undefined;
  /** TypeSafe 의 모델 이름(jev-latest) */
  typesafeModel: string;
  logLevel: string;
  mcpLogProtocol: boolean;
  nodeEnv: string;
  fts5MigrationStatus: 'pending' | 'in_progress' | 'completed' | 'failed';
  walCheckpointIntervalMs: number;
  walSizeWarningThreshold: number;
  walSizeDangerThreshold: number;
  walCheckpointUseDedicatedConnection: boolean;
  walCheckpointMaxRetries: number;
  walCheckpointRetryBackoffMs: number;
  diagnosticsEnabled: boolean;
  diagnosticsIntervalMs: number;
  diagnosticsLogDir: string;
  diagnosticsJsonlMaxBytes: number;
  diagnosticsJsonlRetainFiles: number;
  lockMonitorIntervalMs: number;
  lockMonitorWarningThresholdMs: number;
  lockMonitorDangerThresholdMs: number;
  lockMonitorCriticalThresholdMs: number;
  batchSchedulerEnabled: boolean;
  walCheckpointEnabled: boolean;
  dbLockMonitorEnabled: boolean;
  reflexionObservationOnly: boolean;
  reflexionObservationPinnedMax: number;
  /** Issue #1550: 절차 실행 증거 기록 (기본 false) */
  proceduralExecutionEvidenceEnabled: boolean;
  proceduralExtractionStrategy: 'llm_first' | 'rule_only';
  proceduralLlmExtractorTimeoutMs: number;
  corsAllowedOrigins: string[];
  adminApiKey: string | undefined;
  /**
   * When true, admin Jobs write routes (pause/resume/run) return 403; GETs remain allowed.
   * Env: ADMIN_JOBS_READ_ONLY (default false). Issue #834.
   */
  adminJobsReadOnly: boolean;
  /**
   * When true, admin supersede apply/restore routes accept approvals. Env: SUPERSEDE_APPLY_ENABLED (default false).
   * Keep off until every read path filters superseded memories (#1552). Issue #1551.
   */
  supersedeApplyEnabled: boolean;
  /**
   * 대체 후보 스캔이 끝난 뒤 확정 판정에 근거 인용이 있는 후보를 사람 검토 없이 적용한다.
   * supersedeApplyEnabled 도 켜져 있어야 한다. Env: SUPERSEDE_AUTO_APPLY_ENABLED (default false). Issue #1940.
   */
  supersedeAutoApplyEnabled: boolean;
  /** 자동 적용이 episodic 후보도 적용한다. Env: SUPERSEDE_AUTO_APPLY_EPISODIC (default false). Issue #1940. */
  supersedeAutoApplyEpisodic: boolean;
  /** MEMENTO_API_TOKENS 또는 legacy ADMIN_API_KEY에서 파생된 programmatic API 토큰 */
  apiTokens: ApiTokenEntry[];
  /** HTTP 서버 바인드 주소 (MEMENTO_HTTP_BIND_HOST, 미설정 시 기본 127.0.0.1) */
  httpListenHost: string;
  /** true이면 루프백이 아닌 바인딩에서도 ADMIN_API_KEY 없이 기동 허용 */
  allowInsecureHttpAdmin: boolean;
  recallProfileEnabled: boolean;
  /** @deprecated #2090 부터 검색에서 쓰이지 않는다. 공개 필드라 남긴다. */
  fts5FallbackEnabled: boolean;
  telemetryStoreQueryPlaintext: boolean;
  autoSetAnchorDefault: boolean;
  httpDefaultAgentId: string | undefined;
  ownerScopeMode: 'strict' | 'warn' | 'off';
  sourceStrict: boolean;
  rememberDedupThreshold: number;
  rememberDedupMode: 'warn' | 'strict' | 'off';
  rememberDedupLexicalFloor: number;
  /** 자동 병합: 옛 글의 사실 토큰 포함 비율 하한 (#1923). Env: MEMENTO_REMEMBER_MERGE_FACT_FLOOR */
  rememberMergeFactFloor: number;
  /** 자동 병합: 옛 글의 낱말 포함 비율 하한 (#1923). Env: MEMENTO_REMEMBER_MERGE_WORD_FLOOR */
  rememberMergeWordFloor: number;
  /** remember 응답 related_memories 최대 건수, 0 이면 끔 (#1920). Env: MEMENTO_REMEMBER_RELATED_MAX */
  rememberRelatedMax: number;
  /** related_memories 요약 최대 글자 수 (#1920). Env: MEMENTO_REMEMBER_RELATED_SUMMARY_CHARS */
  rememberRelatedSummaryChars: number;
  /** recall, memory_injection 응답 연관 기억 최대 건수, 0 이면 끔 (#1932). Env: MEMENTO_RELATED_MEMORIES_MAX */
  relatedMemoriesMax: number;
  /** 같은 일의 앞 기록에 이을지 저장 응답에서 묻고 답만 남긴다. Env: MEMENTO_MEMORY_LINK (off 기본, record) */
  memoryLink: 'off' | 'record';
  /** HTTP MCP dual-era rollback gate (#840). Env: MEMENTO_MCP_ERA */
  mcpEra: 'dual' | 'legacy' | 'modern';
  /** 오프라인 모드 강제 (#1094). Env: MEMENTO_OFFLINE_STRICT */
  offlineStrict: boolean;
  /** 프로젝트 스코프 강제 활성화 (#1094). Env: MEMENTO_PROJECT_SCOPE_ENABLED (기본 true) */
  projectScopeEnabled: boolean;
  /** 도구 세부 스코프(tools:read, tools:write) 활성화 (#1094). Env: MEMENTO_GRANULAR_TOOL_SCOPES_ENABLED (기본 true) */
  granularToolScopesEnabled: boolean;
  /** 영구 삭제(wipe_memory) 도구 활성화 (#1094). Env: MEMENTO_WIPE_MEMORY_ENABLED (기본 true) */
  wipeMemoryEnabled: boolean;
  /** 시작 시 로컬 임베딩 모델 미리 올리기. Env: MEMENTO_EMBEDDING_WARMUP_ENABLED (기본 true) */
  embeddingWarmUpEnabled: boolean;
  /** 첨부 기능 전체 (#1937). Env: MEMENTO_ATTACHMENTS_ENABLED (기본 false) */
  attachmentsEnabled: boolean;
  /** 첨부 받는 폴더, 절대 경로. Env: MEMENTO_ATTACHMENT_INBOX_DIR (기본 ~/.memento/inbox, docker 는 compose 가 /app/inbox) */
  attachmentInboxDir: string;
  /** 조회 결과 host_path 를 만들 호스트 쪽 받는 폴더. Env: MEMENTO_ATTACHMENT_INBOX_HOST_DIR (없으면 attachmentInboxDir) */
  attachmentInboxHostDir: string | undefined;
  /** 첨부 파일 하나의 크기 상한(바이트). Env: MEMENTO_ATTACHMENT_MAX_BYTES (기본 10485760) */
  attachmentMaxBytes: number;
  /** 한 호출의 첨부 수 상한. Env: MEMENTO_ATTACHMENT_MAX_PER_CALL (기본 5) */
  attachmentMaxPerCall: number;
  /** 기억 하나에 붙는 첨부 글 합계 상한(글자). Env: MEMENTO_ATTACHMENT_TEXT_MAX_CHARS (기본 15000) */
  attachmentTextMaxChars: number;
  /** 변환 패키지를 설치하는 첨부 모듈 폴더. Env: MEMENTO_ATTACHMENT_MODULES_DIR (기본 ~/.memento/attachment-modules) */
  attachmentModulesDir: string;
  /** 글 층이 없거나 짧은 그림 PDF 쪽을 글자 인식으로 읽는 최대 쪽 수, 0 은 꺼짐 (#1937 단계 5). Env: MEMENTO_ATTACHMENT_PDF_OCR_MAX_PAGES (기본 0, 0~12) */
  attachmentPdfOcrMaxPages: number;
  /** 첨부에서 나온 글이 든 기억을 밖의 모델로 보내도 되는지 (#1937, spec 8절). Env: MEMENTO_ATTACHMENT_TEXT_EGRESS (기본 false) */
  attachmentTextEgress: boolean;
  /** 받아쓰기 명령(#1937 단계 4, spec 19.5). 모양만 본 값이고 실행 파일 검사는 기동 때 한다. Env: MEMENTO_STT_COMMAND (없으면 소리를 받지 않음) */
  sttCommand: readonly string[] | undefined;
  /** 소리 파일 크기 상한(바이트). Env: MEMENTO_STT_MAX_BYTES (기본 209715200, 1~1,024MB) */
  sttMaxBytes: number;
  /** 소리 길이 상한(초). Env: MEMENTO_STT_MAX_SECONDS (기본 1800, 60~14,400) */
  sttMaxSeconds: number;
  /** 받아쓰기 시간 상한의 소리 길이 배수(시간 상한 = 길이 × 배수 + 120초). Env: MEMENTO_STT_TIME_FACTOR (기본 3, 1~20) */
  sttTimeFactor: number;
  /** 그림 설명 명령(#1937 단계 9, spec 21.1). 모양과 검사는 sttCommand 와 같다. Env: MEMENTO_IMAGE_DESCRIBE_COMMAND */
  imageDescribeCommand: readonly string[] | undefined;
  /** 복사본을 만드는 파일 크기 상한(#1937 단계 3, spec 10.1). 0 은 보관하지 않음. Env: MEMENTO_ATTACHMENT_STORE_MAX_BYTES */
  attachmentStoreMaxBytes: number;
  /** 복사본 보관 폴더. 없으면 DB 파일 옆 attachments/ (spec 10.3). Env: MEMENTO_ATTACHMENT_STORE_DIR */
  attachmentStoreDir: string | undefined;
}

/** meta_memory_stats 테이블과 일대일 대응되는 통계 */
export interface MetaMemoryStats {
  memory_id: string;
  recall_count: number;
  success_count: number;
  failure_count: number;
  avg_confidence: number;
  last_recalled_at?: Date;
  created_at: Date;
  updated_at: Date;
}

export interface GetMetaMemoryStatsParams {
  memory_id?: string;
  memory_ids?: string[];
  min_recall_count?: number;
  min_confidence?: number;
  limit?: number;
  /** Only stats of memories this owner owns. Set by the tool from the token binding, never from client params (#1342). */
  owner_id?: string;
  /** Only stats of memories in this project. Set by the tool from the token binding, never from client params (#2038). */
  project_id?: string;
}

export interface MetaMemoryStatsResult {
  items: MetaMemoryStats[];
  total_count: number;
}
