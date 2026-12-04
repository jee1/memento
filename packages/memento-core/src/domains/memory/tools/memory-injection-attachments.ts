/**
 * memory_injection 의 첨부 줄 (#1937 9.2). 본문을 읽을 수 있고 소유한 기억만 줄을 만든다.
 * 번들 빌더가 이 줄을 그 기억 본문 아래에 붙여 저장 자료 경계 안에서 예산에 센다.
 */
import { filterCallerReadableOwnedIds } from '../../../tools/caller-scope.js';
import type { ToolContext } from '../../../tools/types.js';
import { attachmentViewsForOrigins, formatAttachmentLines } from '../attachment/attachment-read-view.js';
import { selectAttachmentOriginSources } from '../repositories/memory-item-repository.js';

export async function attachmentLinesForMemoryIds(
  context: Pick<ToolContext, 'db' | 'boundAgentId' | 'canReadMemories'>,
  ids: readonly string[],
): Promise<Map<string, string>> {
  const rows = selectAttachmentOriginSources(context.db, ids);
  const owned = filterCallerReadableOwnedIds(context, rows.map((row) => row.id));
  const views = await attachmentViewsForOrigins(
    rows.map((row) => ({ id: row.id, originSource: row.originSource })),
    owned,
  );
  return new Map([...views].map(([id, list]) => [id, formatAttachmentLines(list)]));
}
