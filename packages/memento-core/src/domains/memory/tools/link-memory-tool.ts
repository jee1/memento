/**
 * remember 응답의 link_question 에 대한 답을 받아 판정만 기록한다 (MEMENTO_MEMORY_LINK=record).
 * 모델이 적은 대상(earlier_target, target)은 판정 전에 생각하게 하려는 칸이라 어디에도 남기지 않는다.
 */

import { z } from 'zod';
import { BaseTool } from '../../../tools/base-tool.js';
import type { ToolContext, ToolResult } from '../../../tools/types.js';
import { CommonSchemas } from '../../../tools/types.js';
import { callerMemoryScope, callerRecordOwnerId } from '../../../tools/caller-scope.js';
import { logger } from '../../../shared/utils/logger.js';
import { LOCAL_EMBEDDING_MODEL } from '../../../shared/config/embedding-models.js';
import { loadCurrentNativeVector } from '../../../shared/utils/current-native-embedding.js';
import { findLinkCandidates, findSameIssueEarlier } from '../link/memory-link-candidates.js';
import {
  LINK_ANSWER_PROPERTIES,
  LINK_ANSWER_SHAPE,
  LINK_MEMORY_DESCRIPTION,
} from '../link/memory-link-text.js';

const LinkMemorySchema = z.object({
  memory_id: CommonSchemas.MemoryId,
  earlier_id: CommonSchemas.MemoryId,
  ...LINK_ANSWER_SHAPE,
});

export class LinkMemoryTool extends BaseTool {
  constructor() {
    super('link_memory', LINK_MEMORY_DESCRIPTION, {
      type: 'object',
      properties: {
        // 꼴은 zod 가 검사한다. pattern 을 적으면 첨부를 켠 설치의 정의 합계가 8,000자를 넘는다
        memory_id: { type: 'string', description: '새 기록' },
        earlier_id: { type: 'string', description: '앞 기록' },
        ...LINK_ANSWER_PROPERTIES,
      },
      required: ['memory_id', 'earlier_id', ...Object.keys(LINK_ANSWER_PROPERTIES)],
    });
  }

  async handle(params: unknown, context: ToolContext): Promise<ToolResult> {
    const { memory_id, earlier_id, link } = LinkMemorySchema.parse(params);
    this.validateDatabase(context);

    try {
      if (!this.wasAskable(context, memory_id, earlier_id)) return pairNotFound();
      context.services.telemetryService?.record({
        eventType: 'memory.link.judged',
        outcome: 'success',
        ownerId: callerRecordOwnerId(context, undefined, context.agentId),
        extraData: { memory_id, earlier_id, link },
      });
      return this.createSuccessResult({ success: true, memory_id, earlier_id, link });
    } catch (error) {
      logger.warn('link_memory 판정 기록 실패', {
        error: error instanceof Error ? error.message : String(error),
      });
      return pairNotFound();
    }
  }

  /** 저장할 때 물을 만한 짝이었는지 같은 규칙으로 다시 본다 */
  private wasAskable(context: ToolContext, memoryId: string, earlierId: string): boolean {
    if (context.canReadMemories === false) return false;
    const vector = loadCurrentNativeVector(context.db, memoryId, 'minilm');
    // 벡터는 저장 응답이 나간 뒤에 써진다. 바로 온 답이나 임베딩이 실패한 기억의 답은 유사도만 빼고 확인한다
    if (!vector) return findSameIssueEarlier(context.db, memoryId, callerMemoryScope(context)).has(earlierId);
    // 저장된 벡터는 float32 라 물을 때 쓴 벡터와 끝자리가 다르다
    const minSimilarity = LOCAL_EMBEDDING_MODEL.memorySimilarity.memoryLink - 1e-6;
    return findLinkCandidates(context.db, memoryId, vector.embedding, callerMemoryScope(context), minSimilarity)
      .some((candidate) => candidate.id === earlierId);
  }
}

/** 이유와 무관하게 글자까지 같다. 없는 id 와 남의 id 를 가리지 못하게 하려는 것이다 */
function pairNotFound(): ToolResult {
  const error = 'memory pair not found';
  return { content: [{ type: 'text', text: JSON.stringify({ success: false, error }, null, 2) }], error };
}
