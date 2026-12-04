/**
 * recall 결과에 첨부 기억의 `attachments` 칸을 싣는다 (#1937 9.2, 9.3).
 * 메타데이터 보강(#1009)이 채운 origin_source 를 읽는 후단계라 그 뒤에 불린다.
 * 소유한 기억만 싣고 읽기 권한이 없으면 싣지 않는다. 경로를 지운 origin_source 는 recall-tool-results.ts 가 낸다.
 */
import { filterCallerReadableOwnedIds } from '../../../tools/caller-scope.js';
import type { ToolContext } from '../../../tools/types.js';
import type { RecallResultItem, RecallSearchItem } from './recall-tool-types.js';

function hasAttachments(originSource: unknown): boolean {
  return typeof originSource === 'string'
    ? originSource.includes('"attachments"')
    : !!originSource && typeof originSource === 'object' && 'attachments' in originSource;
}

export async function addRecallAttachments(
  context: Pick<ToolContext, 'db' | 'boundAgentId' | 'canReadMemories'>,
  searchItems: readonly RecallSearchItem[],
  results: RecallResultItem[],
): Promise<RecallResultItem[]> {
  const entries = searchItems.flatMap((item) => {
    const id = item.id ?? item.memory_id;
    return id && item.origin_source ? [{ id, originSource: item.origin_source }] : [];
  });
  // 첨부 기록이 든 결과가 없으면 조회 보기 모듈(가드, fs)을 불러오지 않는다
  if (!entries.some((e) => hasAttachments(e.originSource))) return results;
  const { attachmentViewsForOrigins } = await import('../attachment/attachment-read-view.js');
  const views = await attachmentViewsForOrigins(entries, filterCallerReadableOwnedIds(context, entries.map((e) => e.id)));
  if (views.size === 0) return results;
  return results.map((result) => {
    const attachments = views.get(result.memory_id ?? result.id ?? '');
    return attachments ? { ...result, attachments } : result;
  });
}
