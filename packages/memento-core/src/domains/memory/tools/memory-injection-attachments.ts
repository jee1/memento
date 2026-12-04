/**
 * memory_injection 의 첨부 줄 (#1937 9.2). 본문을 읽을 수 있고 소유한 기억만 줄을 만든다.
 * 번들 빌더가 이 줄을 그 기억 본문 아래에 붙여 저장 자료 경계 안에서 예산에 센다.
 */
import { filterCallerReadableOwnedIds } from '../../../tools/caller-scope.js';
import type { ToolContext } from '../../../tools/types.js';
import { logger } from '../../../shared/utils/logger.js';
import { selectAttachmentOriginSources } from '../repositories/memory-item-repository.js';

export async function attachmentLinesForMemoryIds(
  context: Pick<ToolContext, 'db' | 'boundAgentId' | 'boundProjectId' | 'canReadMemories'>,
  ids: readonly string[],
): Promise<Map<string, string>> {
  try {
    const rows = selectAttachmentOriginSources(context.db, ids);
    // 첨부 기록이 든 기억이 없으면 조회 보기 모듈(가드, fs)을 불러오지 않는다
    if (rows.length === 0) return new Map();
    const { attachmentViewsForOrigins, formatAttachmentLines } = await import('../attachment/attachment-read-view.js');
    const owned = filterCallerReadableOwnedIds(context, rows.map((row) => row.id));
    const views = await attachmentViewsForOrigins(
      rows.map((row) => ({ id: row.id, originSource: row.originSource })),
      owned,
    );
    return new Map([...views].map(([id, list]) => [id, formatAttachmentLines(list)]));
  } catch (error) {
    // 덤이라 실패해도 주입을 막지 않는다
    logger.warn('주입 첨부 줄을 만들지 못했다', { error: error instanceof Error ? error.message : String(error) });
    return new Map();
  }
}
