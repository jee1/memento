/**
 * 로컬 임베딩 서비스
 * 임베딩 제공자 값 `minilm` 뒤에서 도는 로컬 모델(`LOCAL_EMBEDDING_MODEL`)로 임베딩을 만든다 (#889, #1729)
 * 
 * 클린코드 원칙:
 * - 단일 책임 원칙: 임베딩 생성만 담당
 * - 의존성 역전: 인터페이스에 의존
 * - 개방-폐쇄: 확장에는 열려있고 수정에는 닫혀있음
 */

// 맨 앞에 둔다: onnxruntime 이 실리기 전에 통계 전송을 끈다
import './ort-telemetry-off.js';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { pipeline, env } from '@huggingface/transformers';
import { LOCAL_EMBEDDING_MODEL, type EmbeddingRole } from '../../../shared/config/embedding-models.js';
import { PIIMasker } from '../../../shared/utils/pii-masker.js';
import { isCliQuiet } from '../../../shared/utils/logger.js';
import { clipMarkRuns } from '../../../shared/utils/unicode-nfc.js';
import type { 
  EmbeddingServiceInterface, 
  EmbeddingResult
} from '../../../shared/types/embedding.types.js';
import {
  estimateEmbeddingTokens,
  generateEmbeddingCacheKey,
  meanPoolNormalize,
} from './embedding-helpers.js';

interface FeatureExtractionTokenizer {
  (text: string, options?: Record<string, unknown>): Promise<{
    input_ids: { data?: Iterable<unknown> } | Iterable<unknown>;
  }>;
  decode(ids: number[], options?: { skip_special_tokens?: boolean }): string;
}

type FeatureExtractionModel = ((
  text: string,
  options: { pooling: 'mean'; normalize: boolean }
) => Promise<{ data?: Iterable<number> } | Iterable<number>>) & {
  tokenizer?: FeatureExtractionTokenizer;
};

declare global {
  var __localEmbeddingModelLoadWarningShown: boolean | undefined;
}

// Node.js 환경에서 Worker 스레드 사용 비활성화
// 이는 ERR_WORKER_PATH 에러를 방지합니다
if (typeof process !== 'undefined' && process.env) {
  // 환경 변수가 설정되지 않은 경우에만 기본값 설정
  if (!process.env.ENABLE_WORKER) {
    env.useBrowserCache = false;
    env.useCustomCache = false;
    // WASM 백엔드 사용 (Worker 스레드 없이 동작)
    if (typeof env.backends === 'undefined') {
      // env.backends는 공식 지원 여부가 불확실하므로 주석 처리
      // env.backends = { onnx: 'cpu' };
    }
  }
}

/** 토크나이저가 NFKC 앞에서 지우는 제어 문자 */
// eslint-disable-next-line no-control-regex -- @huggingface/tokenizers 의 Precompiled 정규화와 같은 목록이다
const TOKENIZER_DROPPED = /[\u0001-\u0008\u000B\u000E-\u001F\u007F\u008F\u009F]/g;

export class LocalEmbeddingService implements EmbeddingServiceInterface {
  // 상수 정의
  private static readonly MODEL_NAME = LOCAL_EMBEDDING_MODEL.storedName;
  private static readonly DIMENSIONS = LOCAL_EMBEDDING_MODEL.dimensions;
  // 모델 창은 512 토큰이고 [CLS]/[SEP] 2개를 제외한 510 이 접두와 본문 한 윈도의 크기다 (#1013, #1729).
  private static readonly WINDOW_TOKENS = 510;
  private static readonly MODEL_MAX_TOKENS = 512;
  // remember 의 content 에는 길이 상한이 없다. 예전에는 1024자 컷이 사실상의 상한이어서
  // 모델 호출이 늘 1회였는데, 그게 사라진 자리에 명시적인 상한을 둔다 (#1013).
  // 16 윈도 = 8,160 토큰 = 한국어 약 17,000자. 운영 DB 최장 기억이 11,688자(약 11 윈도)라 실데이터는 다 들어간다.
  private static readonly MAX_WINDOWS = 16;
  // 토크나이저와 모델에 넘기는 본문의 글자 상한(65,280자). 뒤에서 버릴 부분을 미리 뗀다.
  // 토큰 하나가 평균 8자를 넘지 않는 글은 위 상한만큼의 토큰이 이 안에 다 들어 벡터가 같다. 한국어는 약 2자, 영어는 약 4자다.
  private static readonly MAX_TEXT_CHARS = LocalEmbeddingService.WINDOW_TOKENS * LocalEmbeddingService.MAX_WINDOWS * 8;
  private static readonly MAX_CACHE_ENTRIES = 256;
  private static readonly MAX_WINDOW_CACHE_ENTRIES = 64;
  
  private readonly modelName = LocalEmbeddingService.MODEL_NAME;
  private readonly dimensions = LocalEmbeddingService.DIMENSIONS;
  private model: unknown = null;
  private loadingPromise: Promise<FeatureExtractionModel> | null = null;
  private readonly cache = new Map<string, EmbeddingResult>();
  private readonly windowCache = new Map<string, { vectors: number[][]; tokenCount: number; model: string }>();
  private readonly prefixTokenCounts = new Map<string, number>();

  constructor() {
    // 초기화 로그는 MCP 프로토콜 준수를 위해 출력하지 않음
  }

  /** 저장할 글을 기억 벡터로 만든다. */
  async generateEmbedding(text: string): Promise<EmbeddingResult | null> {
    return this.embed(text, 'passage');
  }

  /** 검색어를 질의 벡터로 만든다. 저장하지 않고, 기억끼리 비교에도 쓰지 않는다 (#1729). */
  async embedQuery(text: string): Promise<EmbeddingResult | null> {
    return this.embed(text, 'query');
  }

  private async embed(text: string, role: EmbeddingRole): Promise<EmbeddingResult | null> {
    this.validateInput(text);

    const cacheKey = cacheKeyFor(role, text);
    const cached = this.cache.get(cacheKey);
    if (cached) {
      this.cache.delete(cacheKey);
      this.cache.set(cacheKey, cached);
      return cached;
    }

    try {
      const { vectors, tokenCount } = await this.getOrComputeWindowEmbeddings(text, role, cacheKey);
      const embedding = meanPoolNormalize(vectors);
      const embeddingResult: EmbeddingResult = {
        embedding,
        model: this.modelName,
        usage: {
          prompt_tokens: tokenCount,
          total_tokens: tokenCount
        }
      };

      this.setBoundedCacheEntry(this.cache, cacheKey, embeddingResult, LocalEmbeddingService.MAX_CACHE_ENTRIES);
      return embeddingResult;

    } catch (error) {
      const maskedError = error instanceof Error ? PIIMasker.maskError(error) : { message: String(error), name: 'Error' };
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      
      // ERR_WORKER_PATH 에러 특별 처리
      // 왜 필요한가? Worker 스레드 에러는 환경 문제이므로 명확한 메시지 제공
      const isWorkerPathError = errorMessage.includes('ERR_WORKER_PATH') || 
                                errorMessage.includes('blob:nodedata');
      
      if (!isCliQuiet()) {
        if (isWorkerPathError) {
          process.stderr.write(`⚠️ 로컬 임베딩 모델 로딩 실패 (Worker 스레드 제한): ${maskedError.message}\n`);
          process.stderr.write('💡 TF-IDF fallback으로 전환됩니다. 차원: 512\n');
        } else {
          process.stderr.write(`❌ 로컬 임베딩 생성 실패: ${maskedError.message}\n`);
        }
      }
      
      // 에러를 다시 던져서 UnifiedEmbeddingService에서 fallback 처리
      // eslint-disable-next-line preserve-caught-error -- the message is masked; a raw cause would expose unmasked PII
      throw new Error(`로컬 임베딩 생성 실패: ${maskedError.message}`);
    }
  }

  /**
   * 서비스 사용 가능 여부 확인
   * TDD: 모델 로딩 상태 확인
   */
  isAvailable(): boolean {
    // 로컬 임베딩 모델은 항상 사용 가능 (모델이 로드되지 않아도 사용 가능)
    // 실제 모델 로딩은 generateEmbedding 호출 시 lazy loading
    return true;
  }

  /**
   * 모델 정보 반환
   * TDD: 올바른 정보 반환
   */
  getModelInfo(): { model: string; dimensions: number; maxTokens: number } {
    return {
      model: this.modelName,
      dimensions: this.dimensions,
      maxTokens: LocalEmbeddingService.MODEL_MAX_TOKENS
    };
  }

  /**
   * 입력 검증
   * 클린코드: 단일 책임 원칙 - 검증만 담당
   */
  private validateInput(text: string): void {
    if (!text || text.trim().length === 0) {
      throw new Error('텍스트가 비어있습니다');
    }
  }

  /**
   * 모델 로딩 (지연 로딩)
   * 클린코드: 단일 책임 원칙 - 모델 로딩만 담당
   */
  private async getModel(): Promise<FeatureExtractionModel> {
    if (this.model) {
      return this.model as FeatureExtractionModel;
    }

    // 실패한 promise 를 남기면 프로세스가 끝날 때까지 같은 오류만 돌려준다.
    this.loadingPromise ??= this.loadModel().catch((error: unknown) => {
      this.loadingPromise = null;
      throw error;
    });
    this.model = await this.loadingPromise;
    return this.model as FeatureExtractionModel;
  }

  /**
   * 실제 모델 로딩
   * Node.js 환경에서 Worker 스레드 문제를 방지하기 위해 옵션 설정
   * 
   * 왜 Worker 스레드를 비활성화하는가?
   * - Node.js 환경에서 onnxruntime-web의 Worker가 blob URL을 지원하지 않음
   * - ERR_WORKER_PATH 에러 발생 시 TF-IDF fallback으로 전환
   * - fallback 시 차원 정보(512)가 명시적으로 전달되어야 함
   */
  private async loadModel(): Promise<FeatureExtractionModel> {
    try {
      // Node.js 환경에서 Worker 스레드 사용을 비활성화
      // 이는 ERR_WORKER_PATH 에러를 방지합니다
      // 모델은 정확한 버전으로 의존하는 npm 패키지 안 폴더에서만 읽는다. 원격 내려받기는 끈다 (#1729).
      env.localModelPath = resolveModelPackageDir();
      env.allowLocalModels = true;
      env.allowRemoteModels = false;
      const model = await pipeline(
        'feature-extraction',
        LOCAL_EMBEDDING_MODEL.storedName,
        {
          // q8 모델 사용 (메모리 사용량 감소)
          dtype: LOCAL_EMBEDDING_MODEL.source.dtype
        }
      );
      if (!isCliQuiet()) process.stderr.write('✅ 로컬 임베딩 모델 로딩 완료\n');
      return model as unknown as FeatureExtractionModel;
    } catch (error) {
      // ERR_WORKER_PATH 에러는 Node.js 환경에서 onnxruntime-web의 Worker가 
      // blob URL을 지원하지 않아 발생하는 환경 문제입니다.
      // 이 경우 경고만 출력하고 fallback(TF-IDF)이 사용되도록 합니다.
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      const isWorkerPathError = errorMessage.includes('ERR_WORKER_PATH') || 
                                errorMessage.includes('blob:nodedata');
      
      // 에러 로깅을 한 번만 출력하도록 조건부 처리
      // 왜 필요한가? 로그 스팸 방지 및 MCP 프로토콜 준수
      if (!globalThis.__localEmbeddingModelLoadWarningShown) {
        if (!isCliQuiet()) {
          if (isWorkerPathError) {
            process.stderr.write(`⚠️ 로컬 임베딩 모델 로딩 실패 (Node.js 환경 제한, TF-IDF fallback 사용): ${errorMessage}\n`);
            process.stderr.write('💡 해결 방법: 환경 변수 ENABLE_WORKER=false 설정 또는 onnxruntime-node 설치 확인\n');
            process.stderr.write('💡 Fallback 시 차원 정보: TF-IDF는 512차원을 사용합니다\n');
          } else {
            const maskedError = error instanceof Error ? PIIMasker.maskError(error) : { message: String(error), name: 'Error' };
            process.stderr.write(`❌ 로컬 임베딩 모델 로딩 실패: ${maskedError.message}\n`);
          }
        }
        globalThis.__localEmbeddingModelLoadWarningShown = true;
      }
      
      throw new Error(`모델 로딩 실패: ${errorMessage}`, { cause: error });
    }
  }

  /**
   * 텍스트 전처리
   * 클린코드: 단일 책임 원칙 - 전처리만 담당
   */
  private preprocessText(text: string): string {
    const processed = text
      .trim()
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .replace(TOKENIZER_DROPPED, '');
    return sliceWholeChars(clipMarkRuns(processed), LocalEmbeddingService.MAX_TEXT_CHARS);
  }

  /**
   * 윈도별 임베딩 벡터를 생성한다.
   *
   * 토크나이저로 윈도를 나눌 수 없으면 전체 텍스트를 한 번 임베딩해 벡터 배열 길이 1을 반환한다.
   */
  private async embedWindows(
    model: FeatureExtractionModel,
    processedText: string,
    role: EmbeddingRole
  ): Promise<{ vectors: number[][]; tokenCount: number }> {
    const prefix = LOCAL_EMBEDDING_MODEL.prefixes[role];
    const windows = await this.splitIntoWindows(model, processedText, prefix);
    if (windows === null) {
      const result = await model(prefix + processedText, { pooling: 'mean', normalize: true });
      return {
        vectors: [Array.from(getEmbeddingIterable(result))],
        tokenCount: estimateEmbeddingTokens(processedText)
      };
    }

    const vectors: number[][] = [];
    for (const window of windows.texts) {
      const result = await model(prefix + window, { pooling: 'mean', normalize: true });
      vectors.push(Array.from(getEmbeddingIterable(result)));
    }
    return { vectors, tokenCount: windows.tokenCount };
  }

  private setBoundedCacheEntry<V>(map: Map<string, V>, key: string, value: V, maxEntries: number): void {
    if (map.has(key)) {
      map.delete(key);
    } else if (map.size >= maxEntries) {
      const oldestKey = map.keys().next().value;
      if (oldestKey !== undefined) {
        map.delete(oldestKey);
      }
    }
    map.set(key, value);
  }

  private async getOrComputeWindowEmbeddings(
    text: string,
    role: EmbeddingRole,
    cacheKey: string
  ): Promise<{ vectors: number[][]; tokenCount: number; model: string }> {
    const cachedWindow = this.windowCache.get(cacheKey);
    if (cachedWindow) {
      this.windowCache.delete(cacheKey);
      this.windowCache.set(cacheKey, cachedWindow);
      return cachedWindow;
    }

    const model = await this.getModel();
    const processedText = this.preprocessText(text);
    const { vectors, tokenCount } = await this.embedWindows(model, processedText, role);
    const windowResult = { vectors, tokenCount, model: this.modelName };
    this.setBoundedCacheEntry(
      this.windowCache,
      cacheKey,
      windowResult,
      LocalEmbeddingService.MAX_WINDOW_CACHE_ENTRIES
    );
    return windowResult;
  }

  /**
   * 윈도별 기억 벡터를 반환한다 (issue 1107).
   *
   * generateEmbedding 과 달리 윈도마다의 벡터를 그대로 노출한다. MaxSim 등 윈도 단위 유사도 계산용 public seam.
   * EmbeddingServiceInterface 에는 포함하지 않는 로컬 임베딩 전용 API다.
   */
  async generateWindowEmbeddings(text: string): Promise<{ vectors: number[][]; tokenCount: number; model: string }> {
    this.validateInput(text);
    return this.getOrComputeWindowEmbeddings(text, 'passage', cacheKeyFor('passage', text));
  }

  /**
   * 토크나이저로 본문을 (510 - 접두 토큰 수)토큰 윈도로 나눈다. 토크나이저가 없으면 null 을 돌려준다.
   */
  private async splitIntoWindows(
    model: FeatureExtractionModel,
    text: string,
    prefix: string
  ): Promise<{ texts: string[]; tokenCount: number } | null> {
    const tokenizer = model.tokenizer;
    if (typeof tokenizer !== 'function' || typeof tokenizer.decode !== 'function') {
      return null;
    }

    try {
      const ids = await tokenIds(tokenizer, text);
      if (ids.length === 0) return null;

      const size = LocalEmbeddingService.WINDOW_TOKENS - (await this.countPrefixTokens(tokenizer, prefix));
      if (ids.length <= size) return { texts: [text], tokenCount: ids.length };

      // 상한을 넘는 뒷부분은 버린다. tokenCount 는 실제로 모델에 들어간 본문 토큰 수를 보고한다.
      const limit = Math.min(ids.length, size * LocalEmbeddingService.MAX_WINDOWS);
      const texts: string[] = [];
      for (let start = 0; start < limit; start += size) {
        texts.push(tokenizer.decode(ids.slice(start, start + size), { skip_special_tokens: true }));
      }
      return { texts, tokenCount: limit };
    } catch {
      // 토크나이저 호출이 실패해도 임베딩 자체는 만들어야 한다. 예전 경로로 되돌린다.
      return null;
    }
  }

  /**
   * 접두 토큰 수. 특수 토큰을 빼고 센다. 기본 옵션으로 세면 빈 접두도 [CLS]/[SEP] 2개가 잡힌다 (#1729).
   */
  private async countPrefixTokens(tokenizer: FeatureExtractionTokenizer, prefix: string): Promise<number> {
    if (prefix === '') return 0;
    const cached = this.prefixTokenCounts.get(prefix);
    if (cached !== undefined) return cached;
    const count = (await tokenIds(tokenizer, prefix)).length;
    this.prefixTokenCounts.set(prefix, count);
    return count;
  }

  /**
   * 캐시 정리
   */
  clearCache(): void {
    this.cache.clear();
    this.windowCache.clear();
  }

  /**
   * 메모리 사용량 확인
   */
  getCacheSize(): number {
    return this.cache.size;
  }
}

/** 모델 패키지 루트. 그 안의 `<storedName>/` 폴더가 transformers.js 의 모델 id 다. */
function resolveModelPackageDir(): string {
  const { packageName } = LOCAL_EMBEDDING_MODEL.source;
  try {
    return dirname(createRequire(import.meta.url).resolve(`${packageName}/package.json`));
  } catch (error) {
    throw new Error(`로컬 임베딩 모델 패키지 ${packageName} 를 찾을 수 없습니다. npm install 을 다시 실행하세요`, { cause: error });
  }
}

/** 결과 캐시와 창 캐시의 키. 같은 글이라도 모델과 역할이 다르면 벡터가 다르다 (#1729). */
function cacheKeyFor(role: EmbeddingRole, text: string): string {
  return generateEmbeddingCacheKey(`${LOCAL_EMBEDDING_MODEL.storedName}:${role}`, text);
}

/** 앞에서 max 자까지 남긴다. 끝이 서로게이트 쌍 가운데면 한 자 덜 남긴다. */
function sliceWholeChars(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

async function tokenIds(tokenizer: FeatureExtractionTokenizer, text: string): Promise<number[]> {
  const encoded = await tokenizer(text, { add_special_tokens: false, truncation: false });
  const raw = encoded.input_ids;
  const iterable = (raw as { data?: Iterable<unknown> }).data ?? (raw as Iterable<unknown>);
  return Array.from(iterable, (value) => Number(value));
}

function getEmbeddingIterable(result: Awaited<ReturnType<FeatureExtractionModel>>): Iterable<number> {
  if (hasEmbeddingData(result)) {
    return result.data ?? [];
  }
  return result;
}

function hasEmbeddingData(value: Awaited<ReturnType<FeatureExtractionModel>>): value is { data?: Iterable<number> } {
  return typeof value === 'object' && value !== null && 'data' in value;
}
