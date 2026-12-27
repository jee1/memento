/**
 * Memento MCP Server 설정 관리
 */

import { capTimerMs } from '../utils/timer-delay.js';
import { config } from 'dotenv';
import type { EmbeddingProvider } from '../types/embedding.types.js';
import type { LLMProvider, MementoConfig } from '../types/memory.types.js';
import { validateConfiguration } from '../utils/configuration-validator.js';
import { isValidConfigurationEnvironment } from '../utils/environment-check.js';
import { parseOwnerScopeMode } from '../utils/owner-scope-mode.js';
import {
  parseRememberDedupLexicalFloor,
  parseRememberMergeFactFloor,
  parseRememberMergeWordFloor,
  parseRememberDedupMode,
  parseRememberDedupThreshold,
  parseRelatedMemoriesMax,
  parseRememberRelatedMax,
  parseRememberRelatedSummaryChars,
} from '../utils/remember-dedup-config.js';
import { parseMcpEraMode } from '../utils/mcp-era-mode.js';
import { parseMemoryLinkMode } from '../utils/memory-link-mode.js';
import { loadLlmProviderOverrideFromEnv } from './llm-provider-override.js';
import {
  parseRelationExtractionOverride,
  syncRelationExtractionProvider,
  warnInvalidRelationExtractionOverride,
} from './relation-extraction-seat.js';
import { resolveApiTokens, resolveCredentialEnv } from './api-tokens.js';
import { resolveAttachmentConfig } from './attachment-config.js';
import {
  DEFAULT_MEMORY_INJECTION_ITEM_SCORE_MIN,
  DEFAULT_RELEVANCE_GATE_THRESHOLD,
  FORGETTING_DEFAULT_MAX_SOFT_DELETES_PER_RUN,
  SUPERSEDE_DEFAULT_MAX_PAIRS,
} from './constants.js';
import {
  providerDimensionDefaults,
  resolveNumber,
  resolveOptionalNumber,
  resolveOptionalString,
  resolveString,
  resolveBoolean,
  getRawEnvValue,
  expandHomeDirPath,
  envDefaultNumber,
} from './environment.js';

export { expandHomeDirPath } from './environment.js';

// 환경 변수 로드 (테스트 subprocess는 repo .env 유입 방지)
if (process.env.NODE_ENV !== 'test') {
  config();
}

const embeddingProvider = (resolveString('EMBEDDING_PROVIDER') as EmbeddingProvider) || 'minilm';
const llmProvider = (resolveString('LLM_PROVIDER') as LLMProvider) || 'auto';

const llmProviderOverrideWarnedKeys = new Set<string>();
const llmProviderOverrides: MementoConfig['llmProviderOverrides'] = {};
const relationExtractionOverride = parseRelationExtractionOverride(
  getRawEnvValue('LLM_PROVIDER_RELATION_EXTRACTION'),
);
warnInvalidRelationExtractionOverride(relationExtractionOverride, llmProviderOverrideWarnedKeys);
syncRelationExtractionProvider(llmProviderOverrides, relationExtractionOverride);
const proceduralProviderOverride = loadLlmProviderOverrideFromEnv(
  'LLM_PROVIDER_PROCEDURAL',
  getRawEnvValue('LLM_PROVIDER_PROCEDURAL'),
  llmProviderOverrideWarnedKeys
);
if (proceduralProviderOverride !== undefined) {
  llmProviderOverrides.procedural = proceduralProviderOverride;
}
const consolidationProviderOverride = loadLlmProviderOverrideFromEnv(
  'LLM_PROVIDER_CONSOLIDATION',
  getRawEnvValue('LLM_PROVIDER_CONSOLIDATION'),
  llmProviderOverrideWarnedKeys
);
if (consolidationProviderOverride !== undefined) {
  llmProviderOverrides.consolidation = consolidationProviderOverride;
}

const embeddingDimensions: number =
  (resolveOptionalNumber('EMBEDDING_DIMENSIONS') ??
  providerDimensionDefaults[embeddingProvider] ??
  providerDimensionDefaults.minilm) as number;

/**
 * #1095 기각 게이트 provider 파싱. 모르는 값은 경고 후 'off' 로 떨어뜨린다.
 * 게이트 오설정이 검색을 죽이면 안 되므로 예외를 던지지 않는다.
 */
export function resolveRejectionGateProvider(): MementoConfig['searchRejectionGate'] {
  const raw = (resolveString('SEARCH_REJECTION_GATE') || 'off').trim().toLowerCase();
  if (raw === 'off' || raw === 'typesafe' || raw === 'ollama') {
    return raw;
  }
  console.warn(
    `[config] SEARCH_REJECTION_GATE="${raw}" 는 알 수 없는 값이다. off 로 처리한다. (off|typesafe|ollama)`
  );
  return 'off';
}

/**
 * #1095 기각 임계값 파싱.
 * resolveNumber 는 Number.parseInt 를 쓰므로 0.5 가 0 으로 잘린다 — 반드시 parseFloat 를 써야 한다.
 */
export function resolveRejectionGateThreshold(): number {
  const raw = resolveString('SEARCH_REJECTION_GATE_THRESHOLD');
  const parsed = Number.parseFloat(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    return DEFAULT_RELEVANCE_GATE_THRESHOLD;
  }
  return parsed;
}

/**
 * #1682 memory_injection 항목 점수 하한. 0 이면 필터 끔.
 * resolveNumber 는 parseInt 라 0.5 가 잘린다 — parseFloat 필수.
 */
export function resolveMemoryInjectionItemScoreMin(): number {
  const raw = resolveString('MEMORY_INJECTION_ITEM_SCORE_MIN');
  const parsed = Number.parseFloat(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    return DEFAULT_MEMORY_INJECTION_ITEM_SCORE_MIN;
  }
  return parsed;
}

/**
 * #1125 게이트 장애 시 정책 파싱. 모르는 값은 경고 후 'open' 으로 떨어뜨린다.
 * 기본이 'open' 인 이유: 'closed' 가 기본이면 WAF 가 막는 본문(코드펜스 + curl -s)을 가진
 * 기억이 자기 자신을 찾는 질의에서 영구히 0건이 된다.
 */
export function resolveRejectionGateOnError(): MementoConfig['searchRejectionGateOnError'] {
  const raw = (resolveString('SEARCH_REJECTION_GATE_ON_ERROR') || 'open').trim().toLowerCase();
  if (raw === 'open' || raw === 'closed') {
    return raw;
  }
  console.warn(
    `[config] SEARCH_REJECTION_GATE_ON_ERROR="${raw}" 는 알 수 없는 값이다. open 으로 처리한다. (open|closed)`
  );
  return 'open';
}

export const SUPERSEDE_MAX_PAIRS_PATTERN = /^(?:[1-9]\d?|1\d\d|200)$/;

/** 대시보드 설정이 process.env 를 바꾸므로 스캔마다 부른다. 1~200 정수 글자가 아니면('1.9', '20abc' 포함) 기본값. */
export function resolveSupersedeMaxPairs(): number {
  const raw = getRawEnvValue('SUPERSEDE_CANDIDATE_SCAN_MAX_PAIRS')?.trim();
  return raw && SUPERSEDE_MAX_PAIRS_PATTERN.test(raw) ? Number(raw) : SUPERSEDE_DEFAULT_MAX_PAIRS;
}

export const FORGETTING_MAX_SOFT_DELETES_PATTERN = /^[1-9]\d{0,5}$/;

/** #2000: 대시보드 설정이 바로 적용되도록 정리마다 부른다. 1~999999 정수 글자가 아니면 기본값. */
export function resolveForgettingMaxSoftDeletesPerRun(): number {
  const raw = getRawEnvValue('FORGETTING_MAX_SOFT_DELETES_PER_RUN')?.trim();
  return raw && FORGETTING_MAX_SOFT_DELETES_PATTERN.test(raw) ? Number(raw) : FORGETTING_DEFAULT_MAX_SOFT_DELETES_PER_RUN;
}

/** 소프트 삭제 뒤 영구 삭제까지의 유예 일수. 망각 정리와 소프트 삭제 목록(#2004)의 만료일이 같은 값을 쓴다 */
export function resolveSoftDeleteGracePeriodDays(): number {
  const raw = process.env.SOFT_DELETE_GRACE_PERIOD_DAYS;
  const n = raw ? parseInt(raw, 10) : 30;
  return Number.isFinite(n) && n > 0 ? n : 30;
}

/** 0 이상 100 이하, 소수점 넷째 자리까지. 이 모양이 아니면('abc', '-1', '1e2', '100.5') 기본값. */
const SUPERSEDE_DAILY_BUDGET_PATTERN = /^(?:\d{1,2}(?:\.\d{1,4})?|100(?:\.0{1,4})?)$/;
/** 설정 탭이 받는 모양. 빈 값은 상한을 끄는 값이다. 해석 함수와 같은 범위여야 저장한 값이 조용히 꺼짐으로 바뀌지 않는다. */
export const SUPERSEDE_DAILY_BUDGET_SETTING_PATTERN = /^(?:\d{1,2}(?:\.\d{1,4})?|100(?:\.0{1,4})?)?$/;

/**
 * #1957: 하루 비용 상한. 설정하지 않았거나 모양이 틀리면 null 이고, 그때는 옛 동작(하루 한 번 스캔, 한 번에 SUPERSEDE_CANDIDATE_SCAN_MAX_PAIRS 쌍)이다.
 * 외부 설치의 API 비용을 우리가 올리지 않으려고 기본을 비워 둔다. 설정 탭이 process.env 를 바로 바꾸므로, 스캔 주기와 어긋나지 않게
 * 배치 스케줄러는 기동 때 readSupersedeDailyBudgetAtBoot 로 한 번만 읽는다.
 */
export function resolveSupersedeDailyBudgetUsd(): number | null {
  const raw = getRawEnvValue('SUPERSEDE_DAILY_BUDGET_USD')?.trim();
  return raw && SUPERSEDE_DAILY_BUDGET_PATTERN.test(raw) ? Number(raw) : null;
}

/** 기동 때 한 번 읽는다. 값이 있는데 모양이 틀려(범위 밖 포함) 옛 동작으로 돌아가면 경고 한 줄을 남긴다. */
export function readSupersedeDailyBudgetAtBoot(): number | null {
  const budget = resolveSupersedeDailyBudgetUsd();
  const raw = getRawEnvValue('SUPERSEDE_DAILY_BUDGET_USD')?.trim();
  if (raw && budget === null) {
    console.warn(
      `[memento] 환경 변수 SUPERSEDE_DAILY_BUDGET_USD="${raw.slice(0, 32)}" 유효하지 않음 (0~100 사이 숫자, 소수 넷째 자리까지). 설정하지 않은 것으로 보고 하루 한 번 SUPERSEDE_CANDIDATE_SCAN_MAX_PAIRS 쌍만 판정합니다.`,
    );
  }
  return budget;
}

export function resolveProceduralExtractionStrategy(): MementoConfig['proceduralExtractionStrategy'] {
  return getRawEnvValue('PROCEDURAL_EXTRACTION_STRATEGY') === 'llm_first' ? 'llm_first' : 'rule_only';
}

const adminApiKey = resolveCredentialEnv('ADMIN_API_KEY');

/**
 * 타이머에 들어가는 ms 환경 변수. 상한을 넘으면 경고하고 상한으로 맞춘다 (#2005).
 * min 이 숫자인 키는 그 값보다 작을 때 경고하고 기본값으로 돌린다 (#2046). 빈 값이나 숫자가 아닌 값은 resolveNumber 가 먼저 기본값으로 바꾼다.
 * min 이 null 인 키는 하한을 걸지 않는다. 배치 검증이 0 이하를 부팅 때 거부하는 주기 키(WAL, 락 모니터)는 하한으로 맞추면 그 거부가 사라진다.
 */
function resolveTimerMs(key: string, options?: Parameters<typeof resolveNumber>[1], min: number | null = 1): number {
  const value = resolveNumber(key, options);
  if (min === null || value >= min) return capTimerMs(value, key);
  const fallback = options?.defaultValue ?? envDefaultNumber(key) ?? min;
  console.warn(`[memento] ${key}=${value} 는 ${min} 보다 작아 기본값 ${fallback}ms 로 되돌립니다.`);
  return capTimerMs(fallback, key);
}

export const mementoConfig: MementoConfig = {
  // 데이터베이스 설정
  dbPath: expandHomeDirPath(resolveString('DB_PATH')),

  // MCP 서버 설정
  serverName: resolveString('MCP_SERVER_NAME'),
  serverVersion: resolveString('MCP_SERVER_VERSION'),
  port: resolveNumber('MCP_SERVER_PORT', { fallbackKeys: ['PORT'] }),

  // 임베딩 설정
  embeddingProvider,
  openaiApiKey: resolveOptionalString('OPENAI_API_KEY'),
  openaiModel: resolveString('OPENAI_MODEL'),
  openaiLlmModel: resolveString('OPENAI_LLM_MODEL'),
  geminiApiKey: resolveOptionalString('GEMINI_API_KEY'),
  geminiModel: resolveString('GEMINI_MODEL'),
  geminiLlmModel: resolveString('GEMINI_LLM_MODEL'),
  anthropicApiKey: resolveOptionalString('ANTHROPIC_API_KEY'),
  anthropicLlmModel: resolveString('ANTHROPIC_LLM_MODEL'),
  embeddingDimensions,
  // LLM 설정
  llmProvider,
  ollamaBaseUrl: resolveString('OLLAMA_BASE_URL'),
  ollamaModel: resolveString('OLLAMA_MODEL'),
  llmModelOverrides: {
    relation_extraction: resolveOptionalString('LLM_MODEL_RELATION_EXTRACTION'),
    procedural: resolveOptionalString('LLM_MODEL_PROCEDURAL'),
    consolidation: resolveOptionalString('LLM_MODEL_CONSOLIDATION'),
  },
  llmProviderOverrides,
  relationExtractionOverride,

  // #1095 검색 기각 게이트
  searchRejectionGate: resolveRejectionGateProvider(),
  searchRejectionGateThreshold: resolveRejectionGateThreshold(),
  searchRejectionGateTimeoutMs: resolveTimerMs('SEARCH_REJECTION_GATE_TIMEOUT_MS'),
  searchRejectionGateDocChars: resolveNumber('SEARCH_REJECTION_GATE_DOC_CHARS'),
  searchRejectionGateOnError: resolveRejectionGateOnError(),
  memoryInjectionItemScoreMin: resolveMemoryInjectionItemScoreMin(),
  memoryInjectionQuerySentences: resolveBoolean('MEMORY_INJECTION_QUERY_SENTENCES', { defaultValue: false }),
  typesafeApiKey: resolveOptionalString('TYPESAFE_API_KEY'),
  typesafeModel: resolveString('TYPESAFE_MODEL'),

  // 로깅 설정
  logLevel: resolveString('LOG_LEVEL'),
  mcpLogProtocol: resolveBoolean('MCP_LOG_PROTOCOL', { defaultValue: false }),

  // 개발 설정
  nodeEnv: resolveString('NODE_ENV'),

  // FTS5 Migration Status (런타임 캐시용, 초기값: 'pending')
  // 실제 값은 데이터베이스에서 로드되며, initializeDatabase에서 업데이트됨
  fts5MigrationStatus: 'pending' as 'pending' | 'in_progress' | 'completed' | 'failed',

  // WAL 체크포인트 스케줄러 설정
  walCheckpointIntervalMs: resolveTimerMs('WAL_CHECKPOINT_INTERVAL_MS', { defaultValue: 300000 }, null),
  walSizeWarningThreshold: resolveNumber('WAL_SIZE_WARNING_THRESHOLD', { defaultValue: 16777216 }),
  walSizeDangerThreshold: resolveNumber('WAL_SIZE_DANGER_THRESHOLD', { defaultValue: 25165824 }),
  walCheckpointUseDedicatedConnection: resolveBoolean('WAL_CHECKPOINT_USE_DEDICATED_CONNECTION', { defaultValue: true }),
  walCheckpointMaxRetries: resolveNumber('WAL_CHECKPOINT_MAX_RETRIES', { defaultValue: 3 }),
  walCheckpointRetryBackoffMs: resolveTimerMs('WAL_CHECKPOINT_RETRY_BACKOFF_MS', { defaultValue: 1000 }, 0),
  diagnosticsEnabled: resolveBoolean('DIAGNOSTICS_ENABLED', { defaultValue: false }),
  diagnosticsIntervalMs: resolveTimerMs('DIAGNOSTICS_INTERVAL_MS', { defaultValue: 15000 }),
  diagnosticsLogDir: resolveString('DIAGNOSTICS_LOG_DIR', { defaultValue: '/app/logs/diagnostics' }),
  diagnosticsJsonlMaxBytes: resolveNumber('DIAGNOSTICS_JSONL_MAX_BYTES', { defaultValue: 64 * 1024 * 1024 }),
  diagnosticsJsonlRetainFiles: resolveNumber('DIAGNOSTICS_JSONL_RETAIN_FILES', { defaultValue: 3 }),

  // 데이터베이스 락 모니터 설정
  lockMonitorIntervalMs: resolveTimerMs('LOCK_MONITOR_INTERVAL_MS', { defaultValue: 60000 }, null),
  lockMonitorWarningThresholdMs: resolveNumber('LOCK_MONITOR_WARNING_THRESHOLD_MS', { defaultValue: 5000 }),
  lockMonitorDangerThresholdMs: resolveNumber('LOCK_MONITOR_DANGER_THRESHOLD_MS', { defaultValue: 30000 }),
  lockMonitorCriticalThresholdMs: resolveNumber('LOCK_MONITOR_CRITICAL_THRESHOLD_MS', { defaultValue: 60000 }),
  batchSchedulerEnabled: resolveBoolean('BATCH_SCHEDULER_ENABLED', { defaultValue: true }),
  walCheckpointEnabled: resolveBoolean('WAL_CHECKPOINT_ENABLED', { defaultValue: true }),
  dbLockMonitorEnabled: resolveBoolean('DB_LOCK_MONITOR_ENABLED', { defaultValue: true }),

  // Procedural Memory 추출 전략 (Issue #57 Phase 2)
  reflexionObservationOnly: resolveBoolean('REFLEXION_OBSERVATION_ONLY', { defaultValue: false }),
  /** REFLEXION_OBSERVATION_ONLY 시 pinned reflexion episodic 총량 상한 (#1578) */
  reflexionObservationPinnedMax: resolveNumber('REFLEXION_OBSERVATION_PINNED_MAX', { defaultValue: 256 }),
  /** Issue #1550: 절차 실행 증거 기록. 채택 게이트는 판정만 하고 기억을 바꾸지 않는다. */
  proceduralExecutionEvidenceEnabled: resolveBoolean('PROCEDURAL_EXECUTION_EVIDENCE_ENABLED', { defaultValue: false }),
  proceduralExtractionStrategy: resolveProceduralExtractionStrategy(),
  proceduralLlmExtractorTimeoutMs: resolveTimerMs('PROCEDURAL_LLM_EXTRACTOR_TIMEOUT_MS', { defaultValue: 10000 }),

  // CORS: 허용 오리진 목록 (환경 변수 CORS_ALLOWED_ORIGINS 쉼표 구분, 비어 있으면 크로스 오리진 미허용)
  corsAllowedOrigins: (resolveOptionalString('CORS_ALLOWED_ORIGINS') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),

  // Admin/API/Quality 인증 (ADMIN_API_KEY 설정 시 해당 라우트에 Bearer 또는 X-API-Key 필요)
  adminApiKey,
  /** Issue #834: Jobs Dashboard write-guard (pause/resume/run → 403 when true) */
  adminJobsReadOnly: resolveBoolean('ADMIN_JOBS_READ_ONLY', { defaultValue: false }),
  /** Issue #1551: 대체 승인 경로. 모든 읽기 경로 필터(#1552) 전에는 켜지 않는다. */
  supersedeApplyEnabled: resolveBoolean('SUPERSEDE_APPLY_ENABLED', { defaultValue: false }),
  /** Issue #1940: 확정 판정과 근거 인용이 있는 대체 후보의 자동 적용. SUPERSEDE_APPLY_ENABLED 도 켜져 있어야 돈다. */
  supersedeAutoApplyEnabled: resolveBoolean('SUPERSEDE_AUTO_APPLY_ENABLED', { defaultValue: false }),
  /** Issue #1940: episodic 은 같은 일의 진행 기록이 대체로 잘못 판정되는 일이 많아 따로 켠다. */
  supersedeAutoApplyEpisodic: resolveBoolean('SUPERSEDE_AUTO_APPLY_EPISODIC', { defaultValue: false }),
  apiTokens: resolveApiTokens(adminApiKey),

  // HTTP 바인드·보안 (원격 바인딩 시 ADMIN_API_KEY 또는 루프백/명시적 insecure 필요)
  httpListenHost: resolveString('MEMENTO_HTTP_BIND_HOST', {
    fallbackKeys: ['HTTP_BIND_HOST'],
    // 신규 클론·ADMIN_API_KEY 미설정에서도 로컬 개발이 동작하도록 루프백 기본값.
    // 모든 인터페이스에 노출하려면 0.0.0.0(또는 ::) + ADMIN_API_KEY 등 명시 필요.
    defaultValue: '127.0.0.1'
  }),
  allowInsecureHttpAdmin: resolveBoolean('MEMENTO_ALLOW_INSECURE_HTTP_ADMIN', { defaultValue: false }),

  recallProfileEnabled: getRawEnvValue('MEMENTO_RECALL_PROFILE') === '1',
  // #2090 부터 검색에서 쓰이지 않는다. 공개 설정 객체(mementoConfig)와 타입(MementoConfig)의 필드라 남긴다.
  fts5FallbackEnabled: resolveBoolean('MEMENTO_FTS5_FALLBACK_ENABLED', { defaultValue: false }),

  telemetryStoreQueryPlaintext: resolveBoolean('TELEMETRY_STORE_QUERY_PLAINTEXT', { defaultValue: false }),

  autoSetAnchorDefault: resolveBoolean('MEMENTO_AUTO_SET_ANCHOR_DEFAULT', { defaultValue: true }),

  httpDefaultAgentId: resolveOptionalString('MEMENTO_HTTP_DEFAULT_AGENT_ID'),
  ownerScopeMode: parseOwnerScopeMode(getRawEnvValue('MEMENTO_OWNER_SCOPE_MODE')),
  sourceStrict: resolveBoolean('MEMENTO_SOURCE_STRICT', { defaultValue: false }),
  rememberDedupThreshold: parseRememberDedupThreshold(getRawEnvValue('MEMENTO_REMEMBER_DEDUP_THRESHOLD')),
  rememberDedupMode: parseRememberDedupMode(getRawEnvValue('MEMENTO_REMEMBER_DEDUP_MODE')),
  rememberDedupLexicalFloor: parseRememberDedupLexicalFloor(getRawEnvValue('MEMENTO_REMEMBER_DEDUP_LEXICAL_FLOOR')),
  rememberMergeFactFloor: parseRememberMergeFactFloor(getRawEnvValue('MEMENTO_REMEMBER_MERGE_FACT_FLOOR')),
  rememberMergeWordFloor: parseRememberMergeWordFloor(getRawEnvValue('MEMENTO_REMEMBER_MERGE_WORD_FLOOR')),
  rememberRelatedMax: parseRememberRelatedMax(getRawEnvValue('MEMENTO_REMEMBER_RELATED_MAX')),
  rememberRelatedSummaryChars: parseRememberRelatedSummaryChars(getRawEnvValue('MEMENTO_REMEMBER_RELATED_SUMMARY_CHARS')),
  relatedMemoriesMax: parseRelatedMemoriesMax(getRawEnvValue('MEMENTO_RELATED_MEMORIES_MAX')),
  memoryLink: parseMemoryLinkMode(getRawEnvValue('MEMENTO_MEMORY_LINK')),
  mcpEra: parseMcpEraMode(getRawEnvValue('MEMENTO_MCP_ERA')),
  offlineStrict: resolveBoolean('MEMENTO_OFFLINE_STRICT', { defaultValue: false }),
  projectScopeEnabled: resolveBoolean('MEMENTO_PROJECT_SCOPE_ENABLED', { defaultValue: true }),
  granularToolScopesEnabled: resolveBoolean('MEMENTO_GRANULAR_TOOL_SCOPES_ENABLED', { defaultValue: true }),
  wipeMemoryEnabled: resolveBoolean('MEMENTO_WIPE_MEMORY_ENABLED', { defaultValue: true }),
  embeddingWarmUpEnabled: resolveBoolean('MEMENTO_EMBEDDING_WARMUP_ENABLED', { defaultValue: true }),

  // #1937 첨부 (기본 꺼짐)
  ...resolveAttachmentConfig(),
};

// 유효성 검사
export function validateConfig(): void {
  if (!isValidConfigurationEnvironment()) {
    return;
  }
  validateConfiguration(mementoConfig, {
    logger: {
      warn: (message?: unknown, ...optionalParams: unknown[]) => {
        process.stderr.write(`[CONFIG WARN] ${String(message)} ${optionalParams.map(String).join(' ')}\n`);
      },
      error: (message?: unknown, ...optionalParams: unknown[]) => {
        process.stderr.write(`[CONFIG ERROR] ${String(message)} ${optionalParams.map(String).join(' ')}\n`);
      }
    }
  });
}
