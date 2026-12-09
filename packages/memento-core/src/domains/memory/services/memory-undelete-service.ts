/**
 * 소프트 삭제 되살리기 (#2004): 행을 되돌린 뒤 지금 검색 모델로 다시 임베딩한다.
 *
 * 소프트 삭제는 임베딩을 지우지 않지만, 유예 중에는 재색인이 삭제된 행을 건너뛴다. 그사이 임베딩 제공자나 모델이
 * 바뀌었거나 임베딩이 생기기 전에 지워진 기억은 되살려도 벡터 검색에 나오지 않는다. 그래서 되살릴 때마다 한 건 재색인한다.
 */

import type Database from 'better-sqlite3';
import { mementoConfig } from '../../../shared/config/index.js';
import { logger } from '../../../shared/utils/logger.js';
import { supersedeByActiveTargetSql } from '../../../shared/utils/memory-filter-sql.js';
import { EmbeddingReindexService } from '../../embedding/index.js';
import { undeleteMemoryItem } from '../../forgetting/index.js';

type ReindexEmbeddingService = NonNullable<ConstructorParameters<typeof EmbeddingReindexService>[1]>;

export type MemoryUndeleteResult =
  | {
      kind: 'undeleted';
      memory_id: string;
      type: string;
      /** 살아 있는 기억을 가리키면 되살려도 recall 에 나오지 않는다. 포인터는 대체 후보 화면에서 되돌린다 */
      superseded_by: string | null;
      hidden_by_supersede: boolean;
      /** working 은 쓰임과 관계없이 created_at 기준으로 만료되어 다음 망각 정리에서 다시 소프트 삭제된다 */
      expires_by_age: boolean;
      /** null: 임베딩 서비스를 쓸 수 없어 재색인하지 않았다. 전문 검색에는 나온다 */
      reindex: { stored: number; failed: number } | null;
    }
  | { kind: 'rejected'; reason: 'not_deleted' | 'purged' | 'not_found' };

export async function undeleteMemory(
  db: Database.Database,
  memoryId: string,
  options: { embeddingService?: ReindexEmbeddingService | null; actor?: string | null } = {},
): Promise<MemoryUndeleteResult> {
  const outcome = undeleteMemoryItem(db, memoryId, { actor: options.actor ?? null });
  if (outcome.kind === 'rejected') return outcome;
  // 재색인을 기다리는 동안 행이 영구 삭제되어도 응답이 깨지지 않게 먼저 읽는다
  const row = db
    .prepare(
      `SELECT m.type, m.superseded_by, ${supersedeByActiveTargetSql('m')} AS hidden FROM memory_item m WHERE m.id = ?`,
    )
    .get(memoryId) as { type: string; superseded_by: string | null; hidden: number };

  let reindex: { stored: number; failed: number } | null = null;
  const embeddingService = options.embeddingService;
  if (embeddingService?.isAvailable()) {
    try {
      const result = await new EmbeddingReindexService(db, embeddingService).reindexByIds([memoryId], {
        provider: mementoConfig.embeddingProvider,
      });
      reindex = { stored: result.storedCount, failed: result.failedCount };
    } catch (error) {
      logger.warn('되살린 기억 재색인 실패', {
        memory_id: memoryId,
        error: error instanceof Error ? error.message : String(error),
      });
      reindex = { stored: 0, failed: 1 };
    }
  }

  return {
    kind: 'undeleted',
    memory_id: memoryId,
    type: row.type,
    superseded_by: row.superseded_by,
    hidden_by_supersede: row.hidden === 1,
    expires_by_age: row.type === 'working',
    reindex,
  };
}
