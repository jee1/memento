/**
 * #1582: 화면에서 바꿀 수 있는 설정 키의 표. 키마다 분기하지 않고 이 표만 읽는다.
 *
 * override 값은 env 와 같은 정규 문자열로 저장한다. 적용은 process.env 에 쓴 뒤 refresh() 로
 * mementoConfig 를 부팅 때와 같은 파서로 다시 계산한다. 비밀값, 인프라, 임베딩 모델은 표에 두지 않는다.
 */
import type { MementoConfig } from '../../shared/types/memory.types.js';
import {
  DEFAULT_MEMORY_INJECTION_ITEM_SCORE_MIN,
  DEFAULT_RELEVANCE_GATE_THRESHOLD,
  FORGETTING_DEFAULT_MAX_SOFT_DELETES_PER_RUN,
  SUPERSEDE_DEFAULT_MAX_PAIRS,
} from '../../shared/config/constants.js';
import {
  FORGETTING_MAX_SOFT_DELETES_PATTERN,
  mementoConfig,
  resolveForgettingMaxSoftDeletesPerRun,
  resolveMemoryInjectionItemScoreMin,
  resolveProceduralExtractionStrategy,
  resolveRejectionGateOnError,
  resolveRejectionGateProvider,
  resolveRejectionGateThreshold,
  resolveSupersedeDailyBudgetUsd,
  resolveSupersedeMaxPairs,
  SUPERSEDE_DAILY_BUDGET_SETTING_PATTERN,
  SUPERSEDE_MAX_PAIRS_PATTERN,
} from '../../shared/config/index.js';
import { getRawEnvValue, resolveBoolean, resolveOptionalString } from '../../shared/config/environment.js';
import {
  parseRelationExtractionOverride,
  RELATION_EXTRACTION_TYPESAFE,
  RELATION_EXTRACTION_TYPESAFE_ALIAS,
  syncRelationExtractionProvider,
} from '../../shared/config/relation-extraction-seat.js';
import { parseRememberDedupMode } from '../../shared/utils/remember-dedup-config.js';
import { getClusterJudgeThreshold, isClusterJudgeEnabled } from '../../shared/config/cluster-judge-config.js';

export interface RuntimeSettingDefinition {
  readonly key: string;
  /** 화면에 보이는 한국어 한 문장. 키가 무엇을 바꾸는지 적는다. */
  readonly description: string;
  readonly kind: 'enum' | 'number' | 'boolean' | 'string';
  readonly allowed?: readonly string[];
  /** 옛 값 → 정본 값. 받아서 정본으로 바꿔 저장하고 `allowed` 에는 나타나지 않는다. */
  readonly aliases?: Readonly<Record<string, string>>;
  readonly range?: { readonly min: number; readonly max: number; readonly minExclusive?: boolean };
  readonly pattern?: RegExp;
  /** 코드 기본값. null 이면 미설정일 때 상위 설정(전역 LLM_PROVIDER 등)을 따른다. */
  readonly defaultValue: string | null;
  readonly defaultSource: string;
  /** immediate: 코드가 매 요청/배치마다 읽는다. restart: 부팅 때 한 번 읽는다(재적용 훅은 #1583 이후). */
  readonly apply: 'immediate' | 'restart';
  readonly risk: 'low' | 'medium' | 'high';
  /** process.env 에서 mementoConfig 필드를 다시 계산한다. 코드가 process.env 를 직접 읽는 키는 비워 둔다. */
  readonly refresh: () => void;
  /** 코드가 지금 쓰는 값의 정규 문자열. env 가 비정규거나 무효여도 실제로 해석된 값을 돌려준다. null 은 상위 설정을 따름. */
  readonly current: () => string | null;
  /** 지금 조합에서 코드가 이 값을 읽지 않으면 그 이유. 읽으면 null. 값을 지우거나 막지는 않는다. */
  readonly inactiveReason?: () => string | null;
}

export interface ReadOnlySettingDefinition {
  readonly key: string;
  readonly secret: boolean;
  /** 있으면 env 대신 이 mementoConfig 필드의 실효값을 보여 준다. */
  readonly config?: keyof MementoConfig;
}

const readsEnvDirectly = (): void => {};

function relationExtractionValue(override: MementoConfig['relationExtractionOverride']): string | null {
  if (override.kind === 'chat') return override.provider;
  return override.kind === 'typesafe' ? RELATION_EXTRACTION_TYPESAFE : null;
}
const boolean = ['true', 'false'] as const;

function typesafeKeyMissing(): boolean {
  return (mementoConfig.typesafeApiKey ?? '').trim() === '';
}

function gateInactiveReason(): string | null {
  const gate = mementoConfig.searchRejectionGate;
  if (gate === 'typesafe') {
    // createRelevanceGate 는 키가 비면 게이트를 만들지 않는다
    return typesafeKeyMissing()
      ? '적용 안 됨: SEARCH_REJECTION_GATE 가 typesafe 인데 TYPESAFE_API_KEY 가 비어 게이트가 만들어지지 않는다'
      : null;
  }
  return gate === 'off'
    ? '적용 안 됨: SEARCH_REJECTION_GATE 가 off 다'
    : `적용 안 됨: SEARCH_REJECTION_GATE 가 ${gate} 라 게이트가 만들어지지 않는다`;
}

const DEFINITIONS: readonly RuntimeSettingDefinition[] = [
  {
    key: 'SEARCH_REJECTION_GATE',
    description: '무관한 질의를 검색 단계에서 거부하는 게이트의 판정 방식을 고른다. off 면 거부하지 않는다.',
    kind: 'enum',
    allowed: ['off', 'typesafe', 'ollama'],
    defaultValue: 'off',
    defaultSource: 'shared/config/environment.ts ENV_DEFAULTS',
    apply: 'immediate',
    risk: 'medium',
    refresh: () => {
      mementoConfig.searchRejectionGate = resolveRejectionGateProvider();
    },
    current: () => mementoConfig.searchRejectionGate,
  },
  {
    key: 'SEARCH_REJECTION_GATE_THRESHOLD',
    description: '상위 후보의 최고 점수가 이 값보다 낮으면 질의를 거부한다(0~1). 높일수록 더 많이 거부한다.',
    kind: 'number',
    range: { min: 0, max: 1 },
    defaultValue: String(DEFAULT_RELEVANCE_GATE_THRESHOLD),
    defaultSource: 'shared/config/constants.ts DEFAULT_RELEVANCE_GATE_THRESHOLD',
    apply: 'immediate',
    risk: 'medium',
    refresh: () => {
      mementoConfig.searchRejectionGateThreshold = resolveRejectionGateThreshold();
    },
    current: () => String(mementoConfig.searchRejectionGateThreshold),
    inactiveReason: gateInactiveReason,
  },
  {
    key: 'MEMORY_INJECTION_ITEM_SCORE_MIN',
    description:
      'memory_injection 이 게이트 top-10 항목 점수 중 이 값 이상만 주입한다(0~1). 0 이면 항목 필터를 끈다.',
    kind: 'number',
    range: { min: 0, max: 1 },
    defaultValue: String(DEFAULT_MEMORY_INJECTION_ITEM_SCORE_MIN),
    defaultSource: 'shared/config/constants.ts DEFAULT_MEMORY_INJECTION_ITEM_SCORE_MIN',
    apply: 'immediate',
    risk: 'medium',
    refresh: () => {
      mementoConfig.memoryInjectionItemScoreMin = resolveMemoryInjectionItemScoreMin();
    },
    current: () => String(mementoConfig.memoryInjectionItemScoreMin),
    inactiveReason: gateInactiveReason,
  },
  {
    key: 'SEARCH_REJECTION_GATE_ON_ERROR',
    description: '게이트가 점수를 하나도 얻지 못했을 때 질의를 통과시킬지(open) 거부할지(closed) 정한다.',
    kind: 'enum',
    allowed: ['open', 'closed'],
    defaultValue: 'open',
    defaultSource: 'shared/config/environment.ts ENV_DEFAULTS',
    apply: 'immediate',
    risk: 'medium',
    refresh: () => {
      mementoConfig.searchRejectionGateOnError = resolveRejectionGateOnError();
    },
    current: () => mementoConfig.searchRejectionGateOnError,
    inactiveReason: gateInactiveReason,
  },
  {
    key: 'CONSOLIDATION_JUDGE',
    description: '통합 후보 군집을 LLM 이 판정하는 단계를 켠다. off 면 판정 없이 진행한다.',
    kind: 'enum',
    allowed: ['off', 'typesafe'],
    defaultValue: 'off',
    defaultSource: 'shared/config/cluster-judge-config.ts isClusterJudgeEnabled',
    apply: 'restart',
    risk: 'low',
    refresh: readsEnvDirectly,
    current: () => (isClusterJudgeEnabled() ? 'typesafe' : 'off'),
  },
  {
    key: 'CONSOLIDATION_JUDGE_THRESHOLD',
    description: '통합 후보 군집 판정에서 통과로 보는 신뢰도 기준값(0 초과 1 이하).',
    kind: 'number',
    range: { min: 0, max: 1, minExclusive: true },
    defaultValue: '0.6',
    defaultSource: 'shared/config/cluster-judge-config.ts getClusterJudgeThreshold',
    apply: 'immediate',
    risk: 'low',
    refresh: readsEnvDirectly,
    current: () => String(getClusterJudgeThreshold()),
    inactiveReason: () => {
      if (!isClusterJudgeEnabled()) return '적용 안 됨: CONSOLIDATION_JUDGE 가 off 다';
      // createClusterJudge 는 키가 비면 판정기를 만들지 않는다
      return typesafeKeyMissing()
        ? '적용 안 됨: CONSOLIDATION_JUDGE 가 typesafe 인데 TYPESAFE_API_KEY 가 비어 판정기가 만들어지지 않는다'
        : null;
    },
  },
  {
    key: 'LLM_PROVIDER_RELATION_EXTRACTION',
    description: '관계 추출에 쓰는 LLM 제공자를 고른다. 비우면 전역 LLM_PROVIDER 를 따른다.',
    kind: 'enum',
    // ponytail: chat 값 목록은 llm-provider-override.ts 와 같아야 하며 spec 이 파서와 대조한다.
    allowed: [RELATION_EXTRACTION_TYPESAFE, 'openai', 'gemini', 'ollama', 'auto'],
    aliases: { [RELATION_EXTRACTION_TYPESAFE_ALIAS]: RELATION_EXTRACTION_TYPESAFE },
    defaultValue: null,
    defaultSource: '전역 LLM_PROVIDER',
    apply: 'immediate',
    risk: 'low',
    refresh: () => {
      const override = parseRelationExtractionOverride(getRawEnvValue('LLM_PROVIDER_RELATION_EXTRACTION'));
      mementoConfig.relationExtractionOverride = override;
      syncRelationExtractionProvider(mementoConfig.llmProviderOverrides, override);
    },
    current: () => relationExtractionValue(mementoConfig.relationExtractionOverride),
  },
  {
    key: 'LLM_MODEL_RELATION_EXTRACTION',
    description: '관계 추출에 쓰는 LLM 모델 이름을 고른다. 비우면 제공자 기본 모델을 쓴다.',
    kind: 'string',
    pattern: /^[A-Za-z0-9._:/-]{1,128}$/,
    defaultValue: null,
    defaultSource: '제공자별 기본 모델(resolveLlmModel)',
    apply: 'immediate',
    risk: 'low',
    refresh: () => {
      mementoConfig.llmModelOverrides.relation_extraction = resolveOptionalString('LLM_MODEL_RELATION_EXTRACTION');
    },
    current: () => mementoConfig.llmModelOverrides.relation_extraction ?? null,
    inactiveReason: () =>
      mementoConfig.relationExtractionOverride.kind === 'typesafe'
        ? '적용 안 됨: 제공자가 typesafe 라 모델은 TYPESAFE_MODEL(기본 jev-latest)을 쓴다'
        : null,
  },
  {
    key: 'FORGETTING_MAX_SOFT_DELETES_PER_RUN',
    description: '망각 정리 한 번에 소프트 삭제하는 기억의 최대 수. 망각 점수가 높은 순으로 지우고 남은 후보는 다음 정리가 이어서 지운다. 48시간이 지난 작업 기억 삭제는 세지 않는다. 자동 정리는 정리 주기(기본 24시간)마다 돈다. 재기동만으로는 돌지 않고, 재기동 뒤 첫 실행은 마지막 성공에서 주기가 지난 때다(성공 기록이 없으면 기동 때). 이때 배치 작업 탭의 수동 실행도 마지막 성공으로 세고, 정리 도구나 관리자 정리 요청은 세지 않는다. 상한은 한 번 실행마다 따로 센다.',
    kind: 'number',
    pattern: FORGETTING_MAX_SOFT_DELETES_PATTERN,
    defaultValue: String(FORGETTING_DEFAULT_MAX_SOFT_DELETES_PER_RUN),
    defaultSource: 'shared/config/constants.ts FORGETTING_DEFAULT_MAX_SOFT_DELETES_PER_RUN',
    apply: 'immediate',
    risk: 'medium',
    refresh: readsEnvDirectly,
    current: () => String(resolveForgettingMaxSoftDeletesPerRun()),
  },
  {
    key: 'SUPERSEDE_CANDIDATE_SCAN_ENABLED',
    description: '대체 후보를 찾는 배치 스캔을 켠다. 스캔은 후보만 만든다. 기억을 바꾸는 것은 승인이나 SUPERSEDE_AUTO_APPLY_ENABLED 자동 적용이다.',
    kind: 'boolean',
    allowed: boolean,
    defaultValue: 'false',
    defaultSource: 'infrastructure/scheduler/batch-scheduler/batch-scheduler-default-config.ts',
    apply: 'immediate',
    risk: 'low',
    refresh: readsEnvDirectly,
    current: () => String(resolveBoolean('SUPERSEDE_CANDIDATE_SCAN_ENABLED', { defaultValue: false })),
  },
  {
    key: 'SUPERSEDE_CANDIDATE_SCAN_MAX_PAIRS',
    description: '스캔 한 번에 판정할 쌍의 최대 수(SUPERSEDE_DAILY_BUDGET_USD 를 비워 둔 기본 동작). 하루 비용 상한을 주었을 때는 단가를 모르는 모델(claude-haiku-5-5 가 아닌 모델)이 24시간에 판정할 쌍의 최대 수. 429 를 받으면 그 전에 멈추고 남은 쌍은 다음 스캔이 맡는다.',
    kind: 'number',
    // 정수만 받는다. range 검사는 소수를 통과시켜 저장값과 적용값이 달라진다.
    pattern: SUPERSEDE_MAX_PAIRS_PATTERN,
    defaultValue: String(SUPERSEDE_DEFAULT_MAX_PAIRS),
    defaultSource: 'shared/config/constants.ts SUPERSEDE_DEFAULT_MAX_PAIRS',
    apply: 'immediate',
    risk: 'low',
    refresh: readsEnvDirectly,
    current: () => String(resolveSupersedeMaxPairs()),
  },
  {
    key: 'SUPERSEDE_DAILY_BUDGET_USD',
    description: '대체 후보 판정에 24시간 동안 쓸 수 있는 비용(USD). 비워 두면 지금처럼 하루 한 번 SUPERSEDE_CANDIDATE_SCAN_MAX_PAIRS 쌍만 판정한다. 값을 주면 스캔이 한 시간마다 돌고 실행당 45쌍, 24시간 지출이 이 값에 닿으면 판정 없이 끝난다. 0 이면 판정하지 않는다. 단가를 아는 모델(claude-haiku-5-5)에만 달러로 센다. 이 값은 스캔 주기와 같이 기동 때 한 번 읽는다. 설정 탭에서 바꾸거나 비우거나 새로 넣어도 다음 기동부터 적용되고, 그때까지는 기동 때의 값으로 돈다.',
    kind: 'number',
    // 빈 값은 상한을 끄는 값이라 저장할 수 있어야 한다. 대시보드에서 올린 상한을 다시 끄는 길이다.
    pattern: SUPERSEDE_DAILY_BUDGET_SETTING_PATTERN,
    defaultValue: '',
    defaultSource: '비어 있음(옛 동작)',
    apply: 'restart',
    risk: 'low',
    refresh: readsEnvDirectly,
    current: () => String(resolveSupersedeDailyBudgetUsd() ?? ''),
  },
  {
    key: 'SUPERSEDE_APPLY_ENABLED',
    description: '사람이 승인한 대체 후보를 실제 기억에 적용하는 API 를 연다. 꺼져 있으면 승인이 403 으로 거절된다.',
    kind: 'boolean',
    allowed: boolean,
    defaultValue: 'false',
    defaultSource: 'shared/config/index.ts',
    apply: 'immediate',
    risk: 'medium',
    refresh: () => {
      mementoConfig.supersedeApplyEnabled = resolveBoolean('SUPERSEDE_APPLY_ENABLED', { defaultValue: false });
    },
    current: () => String(mementoConfig.supersedeApplyEnabled),
  },
  {
    key: 'SUPERSEDE_AUTO_APPLY_ENABLED',
    description:
      '대체 후보 스캔이 끝난 뒤 확정 판정에 근거 인용이 있는 후보를 사람 검토 없이 적용한다. 옛 기억에 포인터만 걸고 지우지 않으며 복원할 수 있다. SUPERSEDE_APPLY_ENABLED 와 SUPERSEDE_CANDIDATE_SCAN_ENABLED 도 켜져 있어야 돈다. 한 번에 최대 50건만 적용한다.',
    kind: 'boolean',
    allowed: boolean,
    defaultValue: 'false',
    defaultSource: 'shared/config/index.ts',
    apply: 'immediate',
    risk: 'medium',
    refresh: () => {
      mementoConfig.supersedeAutoApplyEnabled = resolveBoolean('SUPERSEDE_AUTO_APPLY_ENABLED', { defaultValue: false });
    },
    current: () => String(mementoConfig.supersedeAutoApplyEnabled),
    inactiveReason: () => {
      if (!mementoConfig.supersedeApplyEnabled) {
        return '적용 안 됨: SUPERSEDE_APPLY_ENABLED 가 꺼져 있어 자동 적용도 돌지 않는다';
      }
      return resolveBoolean('SUPERSEDE_CANDIDATE_SCAN_ENABLED', { defaultValue: false })
        ? null
        : '적용 안 됨: 자동 적용은 대체 후보 스캔 잡 안에서 돌아서 SUPERSEDE_CANDIDATE_SCAN_ENABLED 도 켜야 한다';
    },
  },
  {
    key: 'SUPERSEDE_AUTO_APPLY_EPISODIC',
    description:
      '자동 적용이 episodic 후보도 적용한다. 꺼져 있으면 semantic 등만 자동으로 적용한다. episodic 은 같은 일의 진행 기록이 대체로 잘못 판정되는 일이 많아 기본으로 뺐다.',
    kind: 'boolean',
    allowed: boolean,
    defaultValue: 'false',
    defaultSource: 'shared/config/index.ts',
    apply: 'immediate',
    risk: 'medium',
    refresh: () => {
      mementoConfig.supersedeAutoApplyEpisodic = resolveBoolean('SUPERSEDE_AUTO_APPLY_EPISODIC', { defaultValue: false });
    },
    current: () => String(mementoConfig.supersedeAutoApplyEpisodic),
    inactiveReason: () =>
      mementoConfig.supersedeAutoApplyEnabled ? null : '적용 안 됨: SUPERSEDE_AUTO_APPLY_ENABLED 가 꺼져 있어 자동 적용이 돌지 않는다',
  },
  {
    key: 'REFLEXION_OBSERVATION_ONLY',
    description: 'reflexion 이 실패 회고를 검증 전 후보 기억으로만 남기고 기존 절차 기억은 고치지 않게 한다.',
    kind: 'boolean',
    allowed: boolean,
    defaultValue: 'false',
    defaultSource: 'shared/config/index.ts',
    apply: 'immediate',
    risk: 'low',
    refresh: () => {
      mementoConfig.reflexionObservationOnly = resolveBoolean('REFLEXION_OBSERVATION_ONLY', { defaultValue: false });
    },
    current: () => String(mementoConfig.reflexionObservationOnly),
  },
  {
    key: 'PROCEDURAL_EXTRACTION_STRATEGY',
    description: '절차 기억 추출 순서를 정한다. rule_only 는 규칙만, llm_first 는 LLM 을 먼저 쓴다.',
    kind: 'enum',
    allowed: ['rule_only', 'llm_first'],
    defaultValue: 'rule_only',
    defaultSource: 'shared/config/index.ts',
    apply: 'immediate',
    risk: 'low',
    refresh: () => {
      mementoConfig.proceduralExtractionStrategy = resolveProceduralExtractionStrategy();
    },
    current: () => mementoConfig.proceduralExtractionStrategy,
  },
  {
    key: 'MEMENTO_REMEMBER_DEDUP_MODE',
    description: 'remember 가 중복 기억을 만났을 때 경고만(warn), 거절(strict), 검사 안 함(off) 중 하나로 처리한다.',
    kind: 'enum',
    allowed: ['warn', 'strict', 'off'],
    defaultValue: 'warn',
    defaultSource: 'shared/utils/remember-dedup-config.ts',
    apply: 'immediate',
    risk: 'low',
    refresh: () => {
      mementoConfig.rememberDedupMode = parseRememberDedupMode(getRawEnvValue('MEMENTO_REMEMBER_DEDUP_MODE'));
    },
    current: () => mementoConfig.rememberDedupMode,
  },
];

export const SETTING_REGISTRY: ReadonlyMap<string, RuntimeSettingDefinition> = new Map(
  DEFINITIONS.map((definition) => [definition.key, definition]),
);

export const READ_ONLY_SETTINGS: readonly ReadOnlySettingDefinition[] = [
  { key: 'ADMIN_API_KEY', secret: true, config: 'adminApiKey' },
  { key: 'MEMENTO_API_TOKENS', secret: true, config: 'apiTokens' },
  { key: 'OPENAI_API_KEY', secret: true, config: 'openaiApiKey' },
  { key: 'GEMINI_API_KEY', secret: true, config: 'geminiApiKey' },
  { key: 'TYPESAFE_API_KEY', secret: true, config: 'typesafeApiKey' },
  { key: 'ANTHROPIC_API_KEY', secret: true, config: 'anthropicApiKey' },
  { key: 'EMBEDDING_PROVIDER', secret: false, config: 'embeddingProvider' },
  { key: 'EMBEDDING_DIMENSIONS', secret: false, config: 'embeddingDimensions' },
  { key: 'LLM_PROVIDER', secret: false, config: 'llmProvider' },
  { key: 'OPENAI_LLM_MODEL', secret: false, config: 'openaiLlmModel' },
  { key: 'GEMINI_LLM_MODEL', secret: false, config: 'geminiLlmModel' },
  { key: 'OLLAMA_MODEL', secret: false, config: 'ollamaModel' },
  { key: 'ANTHROPIC_LLM_MODEL', secret: false, config: 'anthropicLlmModel' },
  { key: 'TYPESAFE_MODEL', secret: false, config: 'typesafeModel' },
  { key: 'MEMENTO_MCP_ERA', secret: false, config: 'mcpEra' },
  { key: 'MEMENTO_TOOLSET', secret: false },
  { key: 'MEMENTO_OWNER_SCOPE_MODE', secret: false, config: 'ownerScopeMode' },
  { key: 'ENABLE_PII_MASKING', secret: false },
  { key: 'MEMENTO_OFFLINE_STRICT', secret: false, config: 'offlineStrict' },
  { key: 'MEMENTO_ATTACHMENT_TEXT_EGRESS', secret: false, config: 'attachmentTextEgress' },
  { key: 'ADMIN_JOBS_READ_ONLY', secret: false, config: 'adminJobsReadOnly' },
];

const DECIMAL = /^\d+(?:\.\d+)?$/;

/** 별칭이면 정본 값을, 아니면 받은 값을 그대로 돌려준다. */
export function canonicalSettingValue(definition: RuntimeSettingDefinition, raw: string): string {
  return definition.aliases?.[raw] ?? raw;
}

export type NormalizedSettingValue = { value: string } | { message: string };

/** 저장할 정규 문자열을 돌려준다. 형식이 맞지 않으면 허용 범위를 담은 메시지를 돌려준다. */
export function normalizeSettingValue(definition: RuntimeSettingDefinition, raw: unknown): NormalizedSettingValue {
  const refuse = (message: string): NormalizedSettingValue => ({ message: `${definition.key} ${message}` });
  if (typeof raw !== 'string') {
    return refuse('value must be a string');
  }
  if (definition.allowed) {
    const canonical = canonicalSettingValue(definition, raw);
    return definition.allowed.includes(canonical)
      ? { value: canonical }
      : refuse(`must be one of: ${definition.allowed.join(', ')}`);
  }
  if (definition.kind === 'number' && definition.range) {
    const { min, max, minExclusive } = definition.range;
    const parsed = Number(raw);
    const inRange = parsed <= max && (minExclusive ? parsed > min : parsed >= min);
    return raw.length <= 32 && DECIMAL.test(raw) && inRange
      ? { value: String(parsed) }
      : refuse(`must be a decimal number in ${minExclusive ? '(' : '['}${min}, ${max}]`);
  }
  if (definition.pattern) {
    return definition.pattern.test(raw) ? { value: raw } : refuse(`must match ${definition.pattern}`);
  }
  return refuse('has no validation rule');
}
