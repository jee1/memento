/**
 * 기억에 붙은 첨부 파일의 위치 (#1937 spec 9.2, 9.3). 위치를 내는 길은 모두 이 파일을 지난다.
 * 본문을 읽을 수 있고 소유한 기억만 보기를 만든다. 위치는 본문에 섞지 않고 따로 낸 칸이나 서버 표시 줄로만 나간다.
 */
import type Database from 'better-sqlite3';
import { filterCallerReadableOwnedIds } from '../../../tools/caller-scope.js';
import type { ToolContext } from '../../../tools/types.js';
import { logger } from '../../../shared/utils/logger.js';
import type { CallerMemoryScope } from '../../../shared/utils/owned-ids.js';
import { selectAttachmentOriginSources } from '../repositories/memory-item-repository.js';
import { SERVER_LINE_HEADS } from '../../../shared/utils/server-line-heads.js';
import type { AttachmentDownload } from '../attachment/attachment-download.js';
import type { CopyPointer, DescriptionStatus, RecallAttachment } from '../attachment/attachment-read-view.js';
import type { TranscriptionStatus } from '../attachment/attachment-transcription-job.js';

const STATE_WORD: Record<NonNullable<RecallAttachment['state']>, string> = { present: '있음', missing: '없음', changed: '바뀜' };
const TRANSCRIPTION_WORD: Record<TranscriptionStatus, string> = {
  queued: '받아쓰기 대기',
  running: '받아쓰는 중',
  done: '받아쓰기 끝',
  failed: '받아쓰기 실패',
  cancelled: '받아쓰기 취소',
};
/** 끝난 설명은 본문에 있어 주입 줄에 적지 않는다 */
const DESCRIPTION_WORD: Partial<Record<DescriptionStatus, string>> = {
  queued: '설명 쓰는 중',
  running: '설명 쓰는 중',
  failed: '설명 실패',
};

/** 묶임 칸이 없으면 운영자로 보아 위치를 모두 준다. 빠뜨려도 컴파일되니, 받은 ToolContext 를 그대로 넘기거나 attachmentReaderOf 로 만든다 */
export type AttachmentReader = Pick<ToolContext, 'db' | 'boundAgentId' | 'boundProjectId' | 'canReadMemories' | 'localFiles'>;

/** 이 기계의 파일을 여는 호출자에게만 복사본의 절대 경로를 준다 (10.7) */
export function copyPointerFor(reader: Pick<AttachmentReader, 'localFiles'>): CopyPointer {
  return reader.localFiles === true ? 'path' : 'download';
}

export async function attachmentViewsForMemoryIds(
  reader: AttachmentReader,
  ids: readonly string[],
  /** 복사본의 상태도 묻는다. 부른 쪽이 찾은 기억에만 쓰고, 딸려 온 기억(연관, 이웃)에는 쓰지 않는다 */
  opts: { copies?: boolean; /** 보관과 상관없는 기억을 뺀다 */ onlyTracked?: boolean } = {},
): Promise<Map<string, RecallAttachment[]>> {
  try {
    const found = selectAttachmentOriginSources(reader.db, ids);
    // 첨부 기록이 든 기억이 없으면 조회 보기 모듈(가드, fs)을 불러오지 않는다
    if (found.length === 0) return new Map();
    const { attachmentViewsForOrigins, tracksCopies } = await import('../attachment/attachment-read-view.js');
    const rows = opts.onlyTracked ? found.filter((row) => tracksCopies(row.originSource)) : found;
    const owned = filterCallerReadableOwnedIds(reader, rows.map((row) => row.id));
    return await attachmentViewsForOrigins(
      rows.map((row) => ({ id: row.id, originSource: row.originSource })),
      owned,
      reader.db,
      opts.copies ? copyPointerFor(reader) : undefined,
    );
  } catch (error) {
    // 덤이라 실패해도 응답을 막지 않는다
    logger.warn('첨부 위치를 조회하지 못했다', { error: error instanceof Error ? error.message : String(error) });
    return new Map();
  }
}

/** 복사본 하나를 연다(10.7). 소유를 보지 않으므로 대시보드에 로그인한 운영자의 요청에서만 부른다 */
export async function openAttachmentDownload(db: Database.Database, id: string, signal?: AbortSignal): Promise<AttachmentDownload> {
  const download = await import('../attachment/attachment-download.js');
  return download.openAttachmentDownload(db, id, signal);
}

/** 도구 밖 경로(`/api/v1/agent`, MCP 자원)의 부른 쪽. 읽기 스코프는 그 경로가 먼저 확인한다 */
export function attachmentReaderOf(db: Database.Database, scope: CallerMemoryScope): AttachmentReader {
  return { db, boundAgentId: scope.owner_id, boundProjectId: scope.project_id };
}

export type DashboardAttachment = Pick<RecallAttachment, 'index' | 'kind' | 'path' | 'copy'>;

/** 대시보드에 로그인한 운영자에게 보일 복사본 상태(10.7). 보관과 상관없는 기억은 빈 목록이고, 상태를 모르는 첨부는 copy 만 없다 */
export async function dashboardAttachmentsOf(db: Database.Database, memoryId: string): Promise<DashboardAttachment[]> {
  const views = await attachmentViewsForMemoryIds(attachmentReaderOf(db, {}), [memoryId], { copies: true, onlyTracked: true });
  return (views.get(memoryId) ?? []).map(({ index, kind, path, copy }) => ({ index, kind, path, ...(copy ? { copy } : {}) }));
}

/** 위치를 볼 수 있는 첨부 기억에만 `attachments` 칸을 더한다 */
export async function withAttachmentLocations<T extends object>(
  reader: AttachmentReader,
  items: readonly T[],
  idOf: (item: T) => string,
): Promise<Array<T & { attachments?: RecallAttachment[] }>> {
  const views = await attachmentViewsForMemoryIds(reader, items.map(idOf));
  return items.map((item) => {
    const attachments = views.get(idOf(item));
    return attachments ? { ...item, attachments } : item;
  });
}

/**
 * 서버 표시 경계의 위치 줄. 가리키는 기억은 주입 본문의 번호로, 번호가 없는 글(브리프, 연관 기억)은 id 로 적는다.
 * 기능이 꺼져 state 가 없으면 상태 낱말을 빼고 원본의 자리를 적는다.
 * 원본이 없거나 바뀌었다고 확인됐고 복사본이 있으면 복사본의 자리를 적는다(10.7)
 */
export function attachmentLocationLines(memory: number | string, views: readonly RecallAttachment[] = []): string[] {
  return views.map((v) => {
    const copyAt = v.state && v.state !== 'present' && v.copy?.state === 'stored' ? v.copy.path ?? v.copy.download : undefined;
    const words = [
      copyAt ? '복사본 있음' : v.state && STATE_WORD[v.state],
      v.transcription && TRANSCRIPTION_WORD[v.transcription.state],
      v.described && DESCRIPTION_WORD[v.described.state],
    ].filter(Boolean).join(', ') || undefined;
    const location = copyAt ?? v.host_path;
    return typeof memory === 'number'
      ? SERVER_LINE_HEADS.injectionAttachment.render(memory, v.index, location, words)
      : SERVER_LINE_HEADS.memoryAttachment.render(memory, v.index, location, words);
  });
}

/** 에이전트 세션 주입이 쓰는 위치 줄. scope 는 토큰에 묶인 범위다 */
export function agentAttachmentLocations(db: Database.Database): (scope: CallerMemoryScope, ids: readonly string[]) => Promise<string[]> {
  return async (scope, ids) => {
    const views = await attachmentViewsForMemoryIds(attachmentReaderOf(db, scope), ids);
    return ids.flatMap((id, index) => attachmentLocationLines(index + 1, views.get(id)));
  };
}
