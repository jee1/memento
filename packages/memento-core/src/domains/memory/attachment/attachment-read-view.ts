/**
 * 첨부 기억의 조회용 모양 (#1937 9절). recall 의 `attachments` 칸과 memory_injection 서버 표시의 첨부 줄이 같은 값을 쓴다.
 * origin_source 는 옛 행에서 JSON 이 아닌 글일 수 있어 어떤 입력에도 던지지 않는다.
 */
import path from 'node:path';
import { mementoConfig } from '../../../shared/config/index.js';
import { probeInboxFile, type InboxFileState } from './attachment-path-guard.js';
import { replaceUnsafePathChars } from './attachment-path-chars.js';
import { SERVER_LINE_HEADS } from '../../../shared/utils/server-line-heads.js';

export interface AttachmentRef {
  kind: 'image' | 'pdf';
  sha256: string;
  size_bytes: number;
  path: string;
  /** origin_source.attachments 안의 자리(1부터). 모양이 틀려 건너뛴 항목도 자리를 센다 */
  index: number;
}

export interface RecallAttachment {
  /** 1부터 */
  index: number;
  kind: 'image' | 'pdf';
  /** 받는 폴더 기준 상대 경로 */
  path: string;
  /** 호출자가 그 기계에서 여는 절대 경로 */
  host_path: string;
  sha256: string;
  /** 기능이 켜져 있을 때만 */
  state?: InboxFileState;
}

const STATE_WORD: Record<InboxFileState, string> = { present: '있음', missing: '없음', changed: '바뀜' };

function parseObject(value: unknown): Record<string, unknown> | null {
  let parsed = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      return null;
    }
  }
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
}

/** origin_source(JSON 문자열이나 파싱된 객체)에서 첨부 항목만 꺼낸다. 모양이 틀린 항목은 건너뛴다 */
function isInboxRelative(relPath: string): boolean {
  // 백슬래시는 리눅스에서 평범한 글자라 받는 쪽(가드)처럼 받는다. 구분자는 / 뿐이다
  if (!relPath || relPath.startsWith('/')) return false;
  // 백슬래시를 구분자로 읽는 기계(Windows 호스트)에서도 밖으로 나가지 않게 .. 는 두 구분자로 본다
  return !relPath.split('/').some((part) => part === '') && !relPath.split(/[\\/]/).some((part) => part === '..');
}

function parseAttachmentRefs(originSource: unknown): AttachmentRef[] {
  const list = parseObject(originSource)?.attachments;
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry, i): AttachmentRef[] => {
    const e = parseObject(entry);
    if (!e || (e.kind !== 'image' && e.kind !== 'pdf')) return [];
    if (typeof e.path !== 'string' || typeof e.sha256 !== 'string' || typeof e.size_bytes !== 'number') return [];
    // 저장된 경로는 받는 폴더 기준 상대 경로여야 한다. 가져오기나 손으로 고친 행의 절대 경로, .. 는 내보내지 않는다
    if (!isInboxRelative(e.path)) return [];
    return [{ kind: e.kind, sha256: e.sha256, size_bytes: e.size_bytes, path: e.path, index: i + 1 }];
  });
}

/** 제어 문자, 줄 구분 문자, 방향 문자, 보이지 않는 글자를 U+FFFD 로 바꾼다 (9.5) */
function sanitizeDisplayPath(text: string): string {
  // 받을 때 거절하는 집합(가드)과 같은 정규식을 글자마다 쓴다. 하나만 고치면 둘이 어긋나지 않게
  return replaceUnsafePathChars(text);
}

function hostPathOf(relPath: string): string {
  const base = mementoConfig.attachmentInboxHostDir ?? mementoConfig.attachmentInboxDir;
  return path.join(base, ...relPath.split('/'));
}

async function buildAttachmentViews(refs: readonly AttachmentRef[]): Promise<RecallAttachment[]> {
  const probe = mementoConfig.attachmentsEnabled;
  return Promise.all(
    refs.map(async (ref): Promise<RecallAttachment> => ({
      index: ref.index,
      kind: ref.kind,
      path: sanitizeDisplayPath(ref.path),
      host_path: sanitizeDisplayPath(hostPathOf(ref.path)),
      sha256: ref.sha256,
      ...(probe ? { state: await probeInboxFile(ref.path, ref.size_bytes) } : {}),
    })),
  );
}

/** (id, origin_source) 쌍 가운데 허용된 id 의 첨부 칸을 기억 id 별로 만든다. 허용 판단(권한, 소유)은 부르는 쪽이 한다(9.3) */
export async function attachmentViewsForOrigins(
  entries: ReadonlyArray<{ id: string; originSource: unknown }>,
  allowedIds: ReadonlySet<string>,
): Promise<Map<string, RecallAttachment[]>> {
  const out = new Map<string, RecallAttachment[]>();
  await Promise.all(
    entries
      .filter((entry) => allowedIds.has(entry.id))
      .map(async (entry) => {
        const refs = parseAttachmentRefs(entry.originSource);
        if (refs.length > 0) out.set(entry.id, await buildAttachmentViews(refs));
      }),
  );
  return out;
}

/** memory_injection 서버 표시 경계의 첨부 줄. position 은 주입 본문의 기억 번호. 기능이 꺼져 state 가 없으면 상태 낱말을 뺀다 */
export function formatAttachmentLines(position: number, views: readonly RecallAttachment[]): string[] {
  return views.map((v) =>
    SERVER_LINE_HEADS.injectionAttachment.render(position, v.index, v.host_path, v.state ? STATE_WORD[v.state] : undefined),
  );
}
