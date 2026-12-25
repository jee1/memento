import { EmbeddingProviderFactory } from '../providers/embedding-provider-factory.js';
import { LocalEmbeddingService } from './local-embedding-service.js';

/**
 * 실제로 쓰는 제공자가 로컬 모델이면 모델을 올리고 질의 임베딩을 한 번 돌린다.
 * UnifiedEmbeddingService 를 거치지 않는다. 그쪽 상태 검사는 바깥 제공자에도 요청을 보낸다.
 */
export async function warmUpLocalEmbeddingModel(): Promise<void> {
  const service = EmbeddingProviderFactory.getInstance().selectProvider();
  if (service instanceof LocalEmbeddingService) await service.embedQuery('warm-up');
}
