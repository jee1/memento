/**
 * memory_injection 의 서버 표시 경계 (#1937 9.2, #1943). 서버가 확인한 줄(첨부 조회, 부분 대체)을 기억 본문과 다른 글 통로에 둔다.
 * 본문은 저장 자료 경계 안에 갇혀 이 경계를 흉내 낼 수 없다. 번들 빌더가 이 글을 token_budget 에 세고 남은 항목 id 로 다시 만든다.
 */
import { fenceServerNotes } from '../../../shared/utils/stored-material-fence.js';
import type { ToolContext } from '../../../tools/types.js';
import type { RecallAttachment } from '../attachment/attachment-read-view.js';
import { partialSupersedeLines, type PartialSupersedeNote } from '../supersede/supersede-partial-notes.js';
import { attachmentViewsForMemoryIds } from './memory-injection-attachments.js';

type FormatAttachmentLines = (position: number, views: readonly RecallAttachment[]) => string[];

/**
 * 줄 순서는 첨부 줄(기억 번호 순) 다음 부분 대체 줄(기억 번호 순). 번호는 keptIds 안의 자리(1부터)로 주입 본문의 기억 번호와 같다.
 * 줄이 하나도 없으면 경계 전체를 내지 않는다.
 */
export function renderServerNotes(
  keptIds: readonly string[],
  attachmentViews: ReadonlyMap<string, RecallAttachment[]>,
  formatAttachmentLines: FormatAttachmentLines | undefined,
  partialNotes: ReadonlyMap<string, PartialSupersedeNote[]>,
): string {
  const attachmentLines = formatAttachmentLines
    ? keptIds.flatMap((id, index) => formatAttachmentLines(index + 1, attachmentViews.get(id) ?? []))
    : [];
  return fenceServerNotes([...attachmentLines, ...partialSupersedeLines(keptIds, partialNotes)]);
}

/** 번들 빌더에 넘기는 loadServerNotes. 후보 id 로 첨부 조회를 한 번 하고, 남은 id 를 받아 경계 글을 만드는 동기 렌더러를 돌려준다 */
export function createServerNotesLoader(
  context: Pick<ToolContext, 'db' | 'boundAgentId' | 'boundProjectId' | 'canReadMemories'>,
  partialNotes: (memoryIds: readonly string[]) => ReadonlyMap<string, PartialSupersedeNote[]>,
): (candidateIds: string[]) => Promise<(keptIds: string[]) => string> {
  return async (candidateIds) => {
    const views = await attachmentViewsForMemoryIds(context, candidateIds);
    // 첨부 보기가 없으면 조회 보기 모듈은 이미 불러오지 않았다. 있을 때만 (캐시된) 모듈을 가져온다
    const formatAttachmentLines = views.size > 0 ? (await import('../attachment/attachment-read-view.js')).formatAttachmentLines : undefined;
    return (keptIds) => renderServerNotes(keptIds, views, formatAttachmentLines, partialNotes(keptIds));
  };
}
