/**
 * memory_injection 의 서버 표시 줄 (#1937 9.2, #1943). 서버가 확인한 줄(첨부 위치, 부분 대체)을 기억 본문과 다른 글 통로에 둔다.
 * 본문은 저장 자료 경계 안에 갇혀 이 줄들의 경계를 흉내 낼 수 없다. 번들 빌더가 token_budget 에 세고 남은 항목 id 로 다시 만든다.
 */
import { fenceServerNotes } from '../../../shared/utils/stored-material-fence.js';
import type { RelatedMemories } from '../related/related-memories.js';
import { sectionTokens, type ServerNoteLines } from '../services/knowledge-context-bundle-builder.js';
import { partialSupersedeLines, type PartialSupersedeNote } from '../supersede/supersede-partial-notes.js';
import { attachmentLocationLines, attachmentViewsForMemoryIds, type AttachmentReader } from './attachment-locations.js';

/**
 * 번들 빌더에 넘기는 loadServerNotes. 후보 id 로 첨부 위치를 한 번 조회하고, 남은 id 를 받아 줄을 만드는 동기 렌더러를 돌려준다.
 * 번호는 keptIds 안의 자리(1부터)로 주입 본문의 기억 번호와 같다.
 */
export function createServerNotesLoader(
  reader: AttachmentReader,
  partialNotes: (memoryIds: readonly string[]) => ReadonlyMap<string, PartialSupersedeNote[]>,
): (candidateIds: string[]) => Promise<(keptIds: string[]) => ServerNoteLines> {
  return async (candidateIds) => {
    const views = await attachmentViewsForMemoryIds(reader, candidateIds, { copies: true });
    return (keptIds) => ({
      locations: keptIds.flatMap((id, index) => attachmentLocationLines(index + 1, views.get(id))),
      partial: partialSupersedeLines(keptIds, partialNotes(keptIds)),
    });
  };
}

/** 연관 기억의 위치 줄을 뒤에 더한다. 연관 기억까지 싣고 남은 예산(tokensLeft)만 쓰고, 넘치면 뒤에서부터 뺀다 */
export function addRelatedLocations(
  noteLines: readonly string[],
  related: RelatedMemories | undefined,
  tokensLeft: number,
): { lines: string[]; tokens: number } {
  const locations = related?.items.flatMap((item) => attachmentLocationLines(item.memory_id, item.attachments)) ?? [];
  for (let count = locations.length; count > 0; count -= 1) {
    const lines = [...noteLines, ...locations.slice(0, count)];
    const tokens = sectionTokens(fenceServerNotes(lines));
    if (tokens <= tokensLeft) return { lines, tokens };
  }
  return { lines: [...noteLines], tokens: sectionTokens(fenceServerNotes(noteLines)) };
}

/** 브리프의 위치 줄. 브리프 본문처럼 token_budget 과 token_estimate 에 세지 않는다 */
export async function briefLocationLines(reader: AttachmentReader, briefId: string | undefined): Promise<string[]> {
  if (!briefId) return [];
  return attachmentLocationLines(briefId, (await attachmentViewsForMemoryIds(reader, [briefId], { copies: true })).get(briefId));
}
