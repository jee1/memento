/**
 * 첨부 기억의 조회용 모양 (#1937 9절). recall 의 `attachments` 칸과 memory_injection 서버 표시의 첨부 줄이 같은 값을 쓴다.
 * origin_source 는 옛 행에서 JSON 이 아닌 글일 수 있어 어떤 입력에도 던지지 않는다.
 */
import path from 'node:path';
import type Database from 'better-sqlite3';
import { mementoConfig } from '../../../shared/config/index.js';
import type { DescriptionErrorCode, TranscriptionErrorCode } from './attachment-errors.js';
import { descriptionJobStatesFor } from './attachment-description-job.js';
import {
  transcriptionJobStatesFor,
  transcriptionStatusOf,
  type OriginTranscription,
  type TranscriptionJobState,
  type TranscriptionStatus,
} from './attachment-transcription-job.js';
import { hasDescriptionJobTable, hasTranscriptionJobTable } from './attachment-transcription-scope.js';
import { probeInboxFile, type InboxFileState } from './attachment-path-guard.js';
import { replaceUnsafePathChars } from './attachment-path-chars.js';
import { SERVER_LINE_HEADS } from '../../../shared/utils/server-line-heads.js';

export interface AttachmentRef {
  kind: 'image' | 'pdf' | 'audio';
  sha256: string;
  size_bytes: number;
  path: string;
  /** origin_source.attachments 안의 자리(1부터). 모양이 틀려 건너뛴 항목도 자리를 센다 */
  index: number;
  /** 소리 항목의 origin_source 받아쓰기 기록 */
  transcription?: OriginTranscription;
  /** 그림 항목의 origin_source 설명 기록. 작업을 만들지 않은 그림에는 없다 */
  described?: OriginDescription;
}

interface OriginDescription {
  state: 'queued' | 'done' | 'failed';
  error?: DescriptionErrorCode;
  jobId?: string;
}

export type DescriptionStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';

export interface RecallAttachment {
  /** 1부터 */
  index: number;
  kind: 'image' | 'pdf' | 'audio';
  /** 받는 폴더 기준 상대 경로 */
  path: string;
  /** 호출자가 그 기계에서 여는 절대 경로 */
  host_path: string;
  sha256: string;
  /** 기능이 켜져 있을 때만 */
  state?: InboxFileState;
  /** 소리 항목만(19.3). 작업 행이 있으면 그 상태, 없으면 origin_source 값 */
  transcription?: { state: TranscriptionStatus; error?: TranscriptionErrorCode };
  /** 서버가 설명을 맡은 그림만(21.5). 작업 행이 있으면 그 상태, 없으면 origin_source 값 */
  described?: { state: DescriptionStatus; error?: DescriptionErrorCode };
}

const STATE_WORD: Record<InboxFileState, string> = { present: '있음', missing: '없음', changed: '바뀜' };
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
const ORIGIN_DESCRIPTIONS: ReadonlySet<unknown> = new Set(['queued', 'done', 'failed']);
const DESCRIPTION_ERRORS: ReadonlySet<unknown> = new Set<DescriptionErrorCode>([
  'attachment_conversion_failed',
  'attachment_conversion_timeout',
  'attachment_description_unavailable',
  'attachment_description_unclean',
  'attachment_description_interrupted',
]);
const ORIGIN_TRANSCRIPTIONS: ReadonlySet<unknown> = new Set(['queued', 'done', 'failed']);
/** 가져오기나 손으로 고친 행의 글을 그대로 내보내지 않게 아는 코드만 받는다 */
const TRANSCRIPTION_ERRORS: ReadonlySet<unknown> = new Set<TranscriptionErrorCode>([
  'attachment_conversion_failed',
  'attachment_conversion_timeout',
  'attachment_conversion_empty',
  'attachment_transcription_interrupted',
]);

function originTranscriptionOf(e: Record<string, unknown>): OriginTranscription {
  return {
    transcription: (ORIGIN_TRANSCRIPTIONS.has(e.transcription) ? e.transcription : 'queued') as OriginTranscription['transcription'],
    ...(TRANSCRIPTION_ERRORS.has(e.transcription_error) ? { transcription_error: e.transcription_error as TranscriptionErrorCode } : {}),
  };
}

function originDescriptionOf(e: Record<string, unknown>): OriginDescription | undefined {
  if (!ORIGIN_DESCRIPTIONS.has(e.described)) return undefined;
  return {
    state: e.described as OriginDescription['state'],
    ...(DESCRIPTION_ERRORS.has(e.describe_error) ? { error: e.describe_error as DescriptionErrorCode } : {}),
    ...(typeof e.describe_job === 'string' ? { jobId: e.describe_job } : {}),
  };
}

/** 작업 행이 있으면 그 상태. queued 인데 행이 없으면 작업이 없어진 것이라 cancelled(지웠다 되살림, JSONL 가져오기, 옛 백업) */
function descriptionStatusOf(origin: OriginDescription, jobs: JobStates): NonNullable<RecallAttachment['described']> {
  if (origin.state === 'failed') return origin.error ? { state: 'failed', error: origin.error } : { state: 'failed' };
  if (origin.state === 'done') return { state: 'done' };
  return { state: (origin.jobId && jobs.descriptions.get(origin.jobId)) || 'cancelled' };
}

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
    if (!e || (e.kind !== 'image' && e.kind !== 'pdf' && e.kind !== 'audio')) return [];
    if (typeof e.path !== 'string' || typeof e.sha256 !== 'string' || typeof e.size_bytes !== 'number') return [];
    // 저장된 경로는 받는 폴더 기준 상대 경로여야 한다. 가져오기나 손으로 고친 행의 절대 경로, .. 는 내보내지 않는다
    if (!isInboxRelative(e.path)) return [];
    const ref: AttachmentRef = { kind: e.kind, sha256: e.sha256, size_bytes: e.size_bytes, path: e.path, index: i + 1 };
    if (e.kind === 'audio') return [{ ...ref, transcription: originTranscriptionOf(e) }];
    const described = e.kind === 'image' ? originDescriptionOf(e) : undefined;
    return [described ? { ...ref, described } : ref];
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

interface JobStates {
  /** 기억 id, 소리 sha256 순 */
  transcriptions: ReturnType<typeof transcriptionJobStatesFor>;
  /** 작업 id */
  descriptions: ReturnType<typeof descriptionJobStatesFor>;
}

async function buildAttachmentViews(
  refs: readonly AttachmentRef[],
  transcriptions: ReadonlyMap<string, TranscriptionJobState> | undefined,
  jobs: JobStates,
): Promise<RecallAttachment[]> {
  const probe = mementoConfig.attachmentsEnabled;
  return Promise.all(
    refs.map(async (ref): Promise<RecallAttachment> => ({
      index: ref.index,
      kind: ref.kind,
      path: sanitizeDisplayPath(ref.path),
      host_path: sanitizeDisplayPath(hostPathOf(ref.path)),
      sha256: ref.sha256,
      ...(probe ? { state: await probeInboxFile(ref.path, ref.size_bytes) } : {}),
      ...(ref.transcription
        ? { transcription: transcriptionStatusOf(ref.transcription, transcriptions?.get(ref.sha256)) }
        : {}),
      ...(ref.described ? { described: descriptionStatusOf(ref.described, jobs) } : {}),
    })),
  );
}

/** 소리나 설명을 맡은 그림이 있는 기억만 작업 행 상태를 읽는다. 작업 표가 없는 DB 는 origin_source 값으로 본다 */
function jobStatesFor(db: Database.Database | undefined, refsById: ReadonlyMap<string, AttachmentRef[]>): JobStates {
  const idsWith = (has: (ref: AttachmentRef) => boolean) => [...refsById].filter(([, refs]) => refs.some(has)).map(([id]) => id);
  const audioIds = idsWith((r) => r.kind === 'audio');
  const describedIds = idsWith((r) => r.described?.state === 'queued');
  return {
    transcriptions: db && audioIds.length > 0 && hasTranscriptionJobTable(db) ? transcriptionJobStatesFor(db, audioIds) : new Map(),
    descriptions: db && describedIds.length > 0 && hasDescriptionJobTable(db) ? descriptionJobStatesFor(db, describedIds) : new Map(),
  };
}

/** (id, origin_source) 쌍 가운데 허용된 id 의 첨부 칸을 기억 id 별로 만든다. 허용 판단(권한, 소유)은 부르는 쪽이 한다(9.3) */
export async function attachmentViewsForOrigins(
  entries: ReadonlyArray<{ id: string; originSource: unknown }>,
  allowedIds: ReadonlySet<string>,
  /** 받아쓰기와 그림 설명 상태를 작업 행에서 읽을 DB */
  db?: Database.Database,
): Promise<Map<string, RecallAttachment[]>> {
  const refsById = new Map<string, AttachmentRef[]>();
  for (const entry of entries) {
    if (!allowedIds.has(entry.id)) continue;
    const refs = parseAttachmentRefs(entry.originSource);
    if (refs.length > 0) refsById.set(entry.id, refs);
  }
  const jobs = jobStatesFor(db, refsById);
  const out = new Map<string, RecallAttachment[]>();
  await Promise.all(
    [...refsById].map(async ([id, refs]) => {
      out.set(id, await buildAttachmentViews(refs, jobs.transcriptions.get(id), jobs));
    }),
  );
  return out;
}

/** memory_injection 서버 표시 경계의 첨부 줄. position 은 주입 본문의 기억 번호. 기능이 꺼져 state 가 없으면 상태 낱말을 뺀다 */
export function formatAttachmentLines(position: number, views: readonly RecallAttachment[]): string[] {
  return views.map((v) => {
    const words = [
      v.state && STATE_WORD[v.state],
      v.transcription && TRANSCRIPTION_WORD[v.transcription.state],
      v.described && DESCRIPTION_WORD[v.described.state],
    ].filter(Boolean);
    return SERVER_LINE_HEADS.injectionAttachment.render(position, v.index, v.host_path, words.length > 0 ? words.join(', ') : undefined);
  });
}
