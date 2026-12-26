import { EmbeddingProviderFactory } from '../providers/embedding-provider-factory.js';
import { LocalEmbeddingService } from './local-embedding-service.js';

/**
 * 로컬 모델을 올리고 질의 임베딩을 한 번 돌린다.
 * EMBEDDING_PROVIDER 로 거르지 않는다. 새 기억의 벡터는 상태 검사 순서상 설정과 상관없이 로컬 모델이 만든다.
 * UnifiedEmbeddingService 를 거치지 않는다. 그쪽 상태 검사는 바깥 제공자에도 요청을 보낼 수 있다.
 */
export async function warmUpLocalEmbeddingModel(): Promise<void> {
  const service = EmbeddingProviderFactory.getInstance().getProvider('minilm');
  if (service instanceof LocalEmbeddingService) await service.embedQuery('warm-up');
}
