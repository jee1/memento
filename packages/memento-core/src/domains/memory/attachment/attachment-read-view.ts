/**
 * 첨부 기억의 조회용 모양 (#1937 9절). recall 의 `attachments` 칸과 memory_injection 의 첨부 줄이 같은 값을 쓴다.
 * origin_source 는 옛 행에서 JSON 이 아닌 글일 수 있어 어떤 입력에도 던지지 않는다.
 */
import path from 'node:path';
import { mementoConfig } from '../../../shared/config/index.js';
import { probeInboxFile, type InboxFileState } from './attachment-path-guard.js';

export interface AttachmentRef {
  kind: 'image' | 'pdf';
  sha256: string;
  size_bytes: number;
  path: string;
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

/** attachment-path-guard.ts 의 UNSAFE_PATH_CHARS 와 같은 집합. 거는 쪽이 global 이라 따로 둔다 */
const UNSAFE_PATH_CHARS_GLOBAL = /[\p{Cc}\u2028\u2029\u202A-\u202E\u2066-\u2069]/gu;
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
export function parseAttachmentRefs(originSource: unknown): AttachmentRef[] {
  const list = parseObject(originSource)?.attachments;
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry): AttachmentRef[] => {
    const e = parseObject(entry);
    if (!e || (e.kind !== 'image' && e.kind !== 'pdf')) return [];
    if (typeof e.path !== 'string' || typeof e.sha256 !== 'string' || typeof e.size_bytes !== 'number') return [];
    return [{ kind: e.kind, sha256: e.sha256, size_bytes: e.size_bytes, path: e.path }];
  });
}

/** recall 이 내보내는(파싱된) origin_source 에서 attachments[].path 와 size_bytes 를 지운다 */
export function stripAttachmentPaths(originSource: unknown): unknown {
  if (originSource === null || typeof originSource !== 'object' || Array.isArray(originSource)) return originSource;
  const obj = originSource as Record<string, unknown>;
  if (!Array.isArray(obj.attachments)) return originSource;
  return {
    ...obj,
    attachments: obj.attachments.map((entry) => {
      if (entry === null || typeof entry !== 'object') return null;
      const { path: _path, size_bytes: _size, ...rest } = entry as Record<string, unknown>;
      return rest;
    }),
  };
}

/** 제어 문자, 줄 구분 문자, 방향 제어 문자를 U+FFFD 로 바꾼다 (9.5) */
export function sanitizeDisplayPath(text: string): string {
  return text.replace(UNSAFE_PATH_CHARS_GLOBAL, '�');
}

function hostPathOf(relPath: string): string {
  const base = mementoConfig.attachmentInboxHostDir ?? mementoConfig.attachmentInboxDir;
  return path.join(base, ...relPath.split('/'));
}

export async function buildAttachmentViews(refs: readonly AttachmentRef[]): Promise<RecallAttachment[]> {
  const probe = mementoConfig.attachmentsEnabled;
  return Promise.all(
    refs.map(async (ref, i): Promise<RecallAttachment> => ({
      index: i + 1,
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

/** memory_injection 의 첨부 줄. 기능이 꺼져 state 가 없으면 상태 낱말을 뺀다 */
export function formatAttachmentLines(views: readonly RecallAttachment[]): string {
  return views
    .map((v) => `첨부 ${v.index}: ${v.host_path}${v.state ? ` (${STATE_WORD[v.state]})` : ''}`)
    .join('\n');
}
