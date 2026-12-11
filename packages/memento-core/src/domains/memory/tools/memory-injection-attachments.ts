/**
 * memory_injection 의 첨부 조회 (#1937 9.2). 본문을 읽을 수 있고 소유한 기억만 보기를 만든다.
 * 줄은 서버 표시 경계가 만든다(memory-injection-server-notes.ts). 번들 빌더가 그 경계 글을 token_budget 에 센다.
 */
import { filterCallerReadableOwnedIds } from '../../../tools/caller-scope.js';
import type { ToolContext } from '../../../tools/types.js';
import { logger } from '../../../shared/utils/logger.js';
import { selectAttachmentOriginSources } from '../repositories/memory-item-repository.js';
import type { RecallAttachment } from '../attachment/attachment-read-view.js';

export async function attachmentViewsForMemoryIds(
  context: Pick<ToolContext, 'db' | 'boundAgentId' | 'boundProjectId' | 'canReadMemories'>,
  ids: readonly string[],
): Promise<Map<string, RecallAttachment[]>> {
  try {
    const rows = selectAttachmentOriginSources(context.db, ids);
    // 첨부 기록이 든 기억이 없으면 조회 보기 모듈(가드, fs)을 불러오지 않는다
    if (rows.length === 0) return new Map();
    const { attachmentViewsForOrigins } = await import('../attachment/attachment-read-view.js');
    const owned = filterCallerReadableOwnedIds(context, rows.map((row) => row.id));
    return await attachmentViewsForOrigins(
      rows.map((row) => ({ id: row.id, originSource: row.originSource })),
      owned,
      context.db,
    );
  } catch (error) {
    // 덤이라 실패해도 주입을 막지 않는다
    logger.warn('주입 첨부 조회를 하지 못했다', { error: error instanceof Error ? error.message : String(error) });
    return new Map();
  }
}
