/**
 * recall 결과에 첨부 기억의 `attachments` 칸을 싣는다 (#1937 9.2, 9.3).
 * 메타데이터 보강(#1009)이 채운 origin_source 를 읽는 후단계라 그 뒤에 불린다.
 * 소유한 기억만 싣고 읽기 권한이 없으면 싣지 않는다. 경로를 지운 origin_source 는 recall-tool-results.ts 가 낸다.
 *
 * 부른 쪽이 직접 찾지 않은 본문에서는 첨부 글을 뺀다(9.6). 이웃은 늘 딸려 온 기억이다. 자동 검색(`caller` 가 hook)이면 결과 항목도 그렇다.
 */
import { filterCallerReadableOwnedIds } from '../../../tools/caller-scope.js';
import type { SearchCaller } from '../../../shared/types/search.types.js';
import { logger } from '../../../shared/utils/logger.js';
import { attachmentFreeContents, hideAttachmentText } from '../attachment/attachment-auto-text.js';
import { attachmentViewsForMemoryIds, copyPointerFor, type AttachmentReader } from '../tools/attachment-locations.js';
import type { NeighborMemoryItem, RecallResultItem, RecallSearchItem } from './recall-tool-types.js';

function hasAttachments(originSource: unknown): boolean {
  return typeof originSource === 'string'
    ? originSource.includes('"attachments"')
    : !!originSource && typeof originSource === 'object' && 'attachments' in originSource;
}

export async function addRecallAttachments(
  context: AttachmentReader,
  searchItems: readonly RecallSearchItem[],
  results: RecallResultItem[],
): Promise<RecallResultItem[]> {
  const entries = searchItems.flatMap((item) => {
    const id = item.id ?? item.memory_id;
    return id && item.origin_source ? [{ id, originSource: item.origin_source }] : [];
  });
  // 첨부 기록이 든 결과가 없으면 조회 보기 모듈(가드, fs)을 불러오지 않는다
  if (!entries.some((e) => hasAttachments(e.originSource))) return results;
  try {
    const { attachmentViewsForOrigins } = await import('../attachment/attachment-read-view.js');
    const views = await attachmentViewsForOrigins(entries, filterCallerReadableOwnedIds(context, entries.map((e) => e.id)), context.db, copyPointerFor(context));
    if (views.size === 0) return results;
    return results.map((result) => {
      // steps_only 처럼 본문을 뺀 항목 꼴에는 붙이지 않는다
      if (!('content' in result)) return result;
      const attachments = views.get(result.memory_id ?? result.id ?? '');
      return attachments ? { ...result, attachments } : result;
    });
  } catch (error) {
    // 덤이라 실패해도 recall 응답을 막지 않는다
    logger.warn('recall 첨부 칸을 만들지 못했다', { error: error instanceof Error ? error.message : String(error) });
    return results;
  }
}

/** 절차 단계, 회고, 판 비교, 근거 칸에도 첨부 글이 옮겨 담긴다. 첨부 기억은 이 칸만 남긴다 */
const SAFE_FIELDS = [
  'memory_id', 'id', 'type', 'importance', 'created_at', 'final_score', 'uri', 'tags', 'pinned',
  'owner_id', 'project_id', 'attachments', 'partially_superseded_by',
] as const;

function bareItem(item: RecallResultItem, content: string): RecallResultItem {
  const kept = Object.fromEntries(SAFE_FIELDS.flatMap((field) => (item[field] === undefined ? [] : [[field, item[field]]])));
  return { ...kept, content } as RecallResultItem;
}

export async function hideAutoLoadedAttachmentText(
  context: AttachmentReader & { caller?: SearchCaller },
  items: readonly RecallResultItem[],
): Promise<RecallResultItem[]> {
  const { db } = context;
  const neighborIds = items.flatMap((item) => (item.neighbors ?? []).map((neighbor) => neighbor.id));
  const neighborViews = await attachmentViewsForMemoryIds(context, [...new Set(neighborIds)]);
  const neighborsOf = (neighbors: readonly NeighborMemoryItem[]) => hideAttachmentText(db, neighbors).map((neighbor) => {
    const attachments = neighborViews.get(neighbor.id);
    return attachments ? { ...neighbor, attachments } : neighbor;
  });
  const hidden = context.caller === 'hook'
    ? attachmentFreeContents(db, items.map((item) => ({ id: item.memory_id, content: item.content ?? '' })))
    : new Map<string, string>();
  return items.map((item) => {
    const content = hidden.get(item.memory_id);
    const shown = content === undefined ? item : bareItem(item, content);
    return item.neighbors ? { ...shown, neighbors: neighborsOf(item.neighbors) } : shown;
  });
}
