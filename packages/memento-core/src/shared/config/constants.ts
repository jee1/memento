/**
 * 공통 상수 정의
 * 
 * 매직 넘버를 상수로 추출하여 유지보수성을 향상시킵니다.
 * 설정 파일과 함께 사용하여 코드의 가독성과 유지보수성을 개선합니다.
 */

/**
 * 검색 랭킹 관련 상수
 */
export const SEARCH_RANKING = {
  /**
   * 기본 가중치 (ranking-weights.toml에서 오버라이드 가능)
   */
  DEFAULT_WEIGHTS: {
    relevance: 0.45,
    recency: 0.20,
    importance: 0.20,
    process_attribute_fit: 0.1, // θ (Issue #91)
    zeta_fb: 0.05
  },

  /**
   * Procedural Memory 부스트 값
   */
  PROCEDURAL_MEMORY_BOOST: {
    workflow_name_match: 0.1,
    skill_name_match: 0.1,
    trigger_conditions_match: 0.15,
    max_boost: 0.35
  },

  /** Upper bound for `[relevance_signal].scale` (#1180). Expansion beyond this only clamps harder. */
  RELEVANCE_SIGNAL_SCALE_MAX: 5,

  /**
   * 관련성 점수 계산 가중치
   */
  RELEVANCE_WEIGHTS: {
    embedding: 0.60,
    bm25: 0.30,
    tag: 0.05,
    title: 0.05
  }
} as const;

/**
 * 벡터 검색 관련 상수
 */
export const VECTOR_SEARCH = {
  /**
   * 기본 임계값 (threshold)
   */
  DEFAULT_THRESHOLD: 0.5,

  /**
   * Provider별 기본 차원 수
   */
  PROVIDER_DIMENSIONS: {
    lightweight: 512,
    tfidf: 512,
    minilm: 384,
    openai: 1536,
    gemini: 768
  },

  /**
   * 기본 차원 수 (fallback)
   */
  DEFAULT_DIMENSIONS: 512,

  /**
   * 성능 테스트 기본 반복 횟수
   */
  PERFORMANCE_TEST_ITERATIONS: 10
} as const;

/**
 * 하이브리드 검색 관련 상수
 */
export const HYBRID_SEARCH = {
  /**
   * 벡터 점수 척도 규정 (#806).
   * 점수 산출 방식이 바뀌면 이 값을 올려 랭킹 버전 식별자가 달라지게 한다.
   * 'minmax-v1' = 제공자별 결과셋 재조정(교정 전), 'absolute-cosine-v2' = 절대 cosine(교정 후),
   * 'mapped-cosine-v3' = 로컬 임베딩 모델 질의 점수에 질의 점수 사상(LOCAL_EMBEDDING_MODEL.queryScoreMapping)을 건 cosine (#1729).
   */
  VECTOR_SCORE_SCALE: 'mapped-cosine-v3',

  /**
   * Provider별 검색 타임아웃 (밀리초)
   */
  PROVIDER_SEARCH_TIMEOUT_MS: 2000,

  /**
   * 전체 검색 타임아웃 (밀리초)
   */
  OVERALL_SEARCH_TIMEOUT_MS: 5000,

  /**
   * 벡터 검색 결과 제한 배수 (중복 제거를 위해 더 많은 후보 확보)
   */
  VECTOR_SEARCH_LIMIT_MULTIPLIER: 2,

  /**
   * VectorSearchService가 허용하는 prefetch limit 상한
   */
  MAX_VECTOR_PREFETCH_LIMIT: 100,

  /**
   * 벡터 검색 기본 임계값 (일반 경로)
   */
  VECTOR_SEARCH_THRESHOLD: 0.5,

  /**
   * 하이브리드(recall) 전용 벡터 임계값. 긴 쿼리에서도 후보가 나오도록 완화.
   */
  HYBRID_VECTOR_THRESHOLD: 0.38,

  /**
   * When thresholded vector hits < query limit, fill from raw prefetch (#789).
   */
  VECTOR_UNDERFILL_FILL: true,

  /**
   * 기본 벡터 가중치
   */
  DEFAULT_VECTOR_WEIGHT: 0.6,

  /**
   * 기본 텍스트 가중치
   */
  DEFAULT_TEXT_WEIGHT: 0.4,

  /**
   * 적응형 가중치 조정 값
   */
  ADAPTIVE_WEIGHT_ADJUSTMENT: {
    high_text_score_threshold: 0.7,
    high_vector_score_threshold: 0.8,
    medium_score_threshold: 0.5,
    high_text_boost: 0.2,
    high_vector_boost: 0.2,
    medium_boost: 0.1,
    min_weight: 0.2,
    max_weight: 0.8
  },

  /**
   * 쿼리 분석 임계값
   */
  QUERY_ANALYSIS: {
    phrase_min_words: 3,
    short_query_max_length: 10
  },

  /**
   * FTS 짧은/긴 분류 경계 — 이 값을 초과하면 FTS_MAX_TOKENS_FOR_OR개만 OR에 포함(고르는 순서는 orderForCap) (#807: 짧은·긴 모두 OR)
   */
  FTS_OR_ABOVE_TOKEN_COUNT: 5,

  /**
   * FTS OR 쿼리에 넣는 질의 낱말 수 상한 (과도한 OR 방지). 낱말마다 조사 뗀 꼴이 하나 더 붙어 FTS 낱말은 최대 이 값의 두 배다 (#1821)
   */
  FTS_MAX_TOKENS_FOR_OR: 8,

  /**
   * FTS 접두(*) 최소 어간 길이 — 미만은 정확 매치만 (#807)
   */
  FTS_MIN_PREFIX_STEM_LENGTH: 2
} as const;

/**
 * #1387 기각 게이트 기본 임계값 (`SEARCH_REJECTION_GATE_THRESHOLD`).
 * 보존된 docker 로그 12건에서 topScore [0.4, 0.5) 기각의 거짓 기각은 6/11.
 * 질의 원문과 라벨은 비공개라 이 비율은 그 표본 한 번의 값이다.
 * 이전 기본값 0.5 는 2026-09-23 운영 DB 실측(무관 질의 top1 0.010~0.360, T=0.5 에서 무관 0/12 통과)이었다.
 */
export const DEFAULT_RELEVANCE_GATE_THRESHOLD = 0.4;

/**
 * #1682 memory_injection 항목 필터 기본 임계값 (`MEMORY_INJECTION_ITEM_SCORE_MIN`).
 * 게이트가 top-10 에 매긴 항목 점수 중 이 값 이상만 주입한다. 0 이면 끈다.
 * #1680 1단계 측정(검증 29질의)에서 임계 0.5 를 골랐다.
 */
export const DEFAULT_MEMORY_INJECTION_ITEM_SCORE_MIN = 0.5;

/**
 * #1407 Gemini LLM 기본 모델 (`GEMINI_LLM_MODEL`, personal agent `MEMENTO_PERSONAL_AGENT_GEMINI_MODEL`).
 * 고정 버전 `gemini-2.0-flash` 가 은퇴해 404 가 났다. 별칭은 은퇴하지 않는다. 버전 고정은 env 로 한다.
 * 2026-10-18 이 별칭은 gemini-3.8-flash 를 가리켰고 thinkingBudget 0 + JSON 응답이 정상이었다.
 */
export const DEFAULT_GEMINI_LLM_MODEL = 'gemini-flash-latest';
export const DEFAULT_ANTHROPIC_LLM_MODEL = 'claude-haiku-5-5';
/** #1840: 대체 후보 스캔 한 번의 판정 시도 수. 주인 결정으로 5 에서 20. 비용 상한(#1957)을 켜면 단가를 모르는 모델의 24시간 상한이 된다. */
export const SUPERSEDE_DEFAULT_MAX_PAIRS = 20;
/** #2000: 망각 정리 한 번에 소프트 삭제하는 기억 수의 기본 상한(working TTL 삭제는 세지 않는다). */
export const FORGETTING_DEFAULT_MAX_SOFT_DELETES_PER_RUN = 100;
/** #1957: 스캔 실행 하나의 쌍 수. 잡 제한 5분(`jobTimeout`) 안에 끝나게 쌍당 90번째 5.4초(#1840 측정)로 243초. */
export const SUPERSEDE_PAIRS_PER_RUN = 45;
