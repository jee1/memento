/**
 * 첨부 기억의 조회용 모양 (#1937 9절). recall 의 `attachments` 칸과 memory_injection 서버 표시의 첨부 줄이 같은 값을 쓴다.
 * origin_source 는 옛 행에서 JSON 이 아닌 글일 수 있어 어떤 입력에도 던지지 않는다.
 */
import path from 'node:path';
import type Database from 'better-sqlite3';
import { mementoConfig } from '../../../shared/config/index.js';
import { logger } from '../../../shared/utils/logger.js';
import { AttachmentError, type DescriptionErrorCode, type TranscriptionErrorCode } from './attachment-errors.js';
import { storeStep } from './attachment-inbox-lane.js';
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
import { probeInTime } from './attachment-probe-lane.js';
import { replaceUnsafePathChars } from './attachment-path-chars.js';
import { findStoredCopy, isStoringEnabled, possibleStoreRoot, storedFileOf } from './attachment-store.js';
import { storedRowsOfAll, type StoredCopyRow } from './attachment-store-rows.js';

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
  /** 저장할 때 복사본을 보관했다. 지금 파일이 있는지는 모른다 */
  stored: boolean;
}

interface OriginDescription {
  state: 'queued' | 'done' | 'failed';
  error?: DescriptionErrorCode;
  jobId?: string;
}

export type DescriptionStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';

/** 복사본을 가리키는 칸(10.7). path 는 이 기계의 파일을 여는 호출자(stdio), download 는 HTTP 호출자에게 준다 */
export type CopyPointer = 'path' | 'download';

export interface AttachmentCopy {
  /** missing 은 보관했다고 적혔는데 행이나 파일이 없다. not_stored 는 보관하지 않았다 */
  state: 'stored' | 'missing' | 'not_stored';
  /** stored 이고 CopyPointer 가 path 일 때. 복사본의 절대 경로 */
  path?: string;
  /** stored 이고 CopyPointer 가 download 일 때. 대시보드에 로그인한 브라우저로 여는 주소 */
  download?: string;
}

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
  /** 부른 쪽이 복사본을 물었고, 보관이 켜졌거나 이 기억의 첨부를 보관한 적이 있을 때만. 보관 폴더를 읽지 못해 상태를 모르면 없다 */
  copy?: AttachmentCopy;
}

/** 조회 한 번이 복사본 확인에 쓰는 시간. 받는 폴더의 상한(attachment-probe-lane.ts)과 같다 */
const COPY_LIMIT_MS = 500;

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
    const ref: AttachmentRef = { kind: e.kind, sha256: e.sha256, size_bytes: e.size_bytes, path: e.path, index: i + 1, stored: e.stored === true };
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

function buildAttachmentViews(
  refs: readonly AttachmentRef[],
  states: ReadonlyMap<AttachmentRef, InboxFileState>,
  copies: ReadonlyMap<AttachmentRef, AttachmentCopy>,
  transcriptions: ReadonlyMap<string, TranscriptionJobState> | undefined,
  jobs: JobStates,
): RecallAttachment[] {
  return refs.map((ref): RecallAttachment => ({
    index: ref.index,
    kind: ref.kind,
    path: sanitizeDisplayPath(ref.path),
    host_path: sanitizeDisplayPath(hostPathOf(ref.path)),
    sha256: ref.sha256,
    // 기능이 꺼지면 state 칸이 없다
    ...(states.has(ref) ? { state: states.get(ref) } : {}),
    ...(ref.transcription
      ? { transcription: transcriptionStatusOf(ref.transcription, transcriptions?.get(ref.sha256)) }
      : {}),
    ...(ref.described ? { described: descriptionStatusOf(ref.described, jobs) } : {}),
    ...(copies.has(ref) ? { copy: copies.get(ref) } : {}),
  }));
}

/** 복사본 하나의 상태를 실제 파일을 보고 정하는 확인. 파일을 열지 않는다 */
type CopyProbe = { ref: AttachmentRef; look: () => Promise<AttachmentCopy> };

const isTracked = (refs: readonly AttachmentRef[]): boolean => refs.length > 0 && (isStoringEnabled() || refs.some((ref) => ref.stored));

/** 이 기억의 첨부에 복사본 상태를 묻는가. 보관이 켜졌거나 보관한 적 있는 기억이다 */
export function tracksCopies(originSource: unknown): boolean {
  return isTracked(parseAttachmentRefs(originSource));
}

/** 보관을 켠 적 없는 설치의 기억은 행도 파일도 보지 않는다 */
function copyProbesFor(db: Database.Database, refsById: ReadonlyMap<string, AttachmentRef[]>, pointer: CopyPointer): CopyProbe[] {
  const asked = [...refsById].filter(([, refs]) => isTracked(refs));
  if (asked.length === 0) return [];
  const root = possibleStoreRoot(db);
  const rows = root ? storedRowsOfAll(db, asked.map(([id]) => id)) : [];
  return asked.flatMap(([id, refs]) => refs.map((ref): CopyProbe => {
    const own = rows.filter((row) => row.memory_id === id && row.source_sha256 === ref.sha256);
    return {
      ref,
      look: async () => {
        const found = root && (await findStoredCopy(root, own));
        if (found) return { state: 'stored', ...pointerTo(root, found, pointer) };
        return { state: ref.stored || own.length > 0 ? 'missing' : 'not_stored' };
      },
    };
  }));
}

/**
 * 복사본의 상태. 받는 폴더가 아니라 보관 폴더의 줄(storeStep)에 세워, 한쪽 폴더가 멈춰도 다른 쪽의 상태는 남긴다.
 * 상한을 넘기거나 읽지 못한 첨부는 결과에 없다. 모르는 것을 missing 으로 적지 않는다
 */
async function copyStatesOf(probes: readonly CopyProbe[]): Promise<Map<AttachmentRef, AttachmentCopy>> {
  const copies = new Map<AttachmentRef, AttachmentCopy>();
  if (probes.length === 0) return copies;
  const limit = AbortSignal.timeout(COPY_LIMIT_MS);
  for (const { ref, look } of probes) {
    try {
      copies.set(ref, await storeStep(look, undefined, limit));
    } catch (error) {
      logger.warn('복사본의 상태를 확인하지 못해 copy 칸을 뺀다', { code: (error as NodeJS.ErrnoException).code });
      // 멈춘 폴더에는 나머지도 묻지 않는다
      if (error instanceof AttachmentError) break;
    }
  }
  return copies;
}

function pointerTo(root: string, row: StoredCopyRow, pointer: CopyPointer): Pick<AttachmentCopy, 'path' | 'download'> {
  return pointer === 'path' ? { path: sanitizeDisplayPath(storedFileOf(root, row) ?? '') } : { download: `/admin/attachments/${row.id}` };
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
  /** 주면 복사본의 상태도 싣는다 */
  copyPointer?: CopyPointer,
): Promise<Map<string, RecallAttachment[]>> {
  const refsById = new Map<string, AttachmentRef[]>();
  for (const entry of entries) {
    if (!allowedIds.has(entry.id)) continue;
    const refs = parseAttachmentRefs(entry.originSource);
    if (refs.length > 0) refsById.set(entry.id, refs);
  }
  const states = new Map<AttachmentRef, InboxFileState>();
  const inboxRefs = mementoConfig.attachmentsEnabled ? [...refsById.values()].flat() : [];
  const probes = inboxRefs.map((ref) => async () => void states.set(ref, await probeInboxFile(ref.path, ref.size_bytes)));
  // 받는 폴더의 확인은 한 번에 하나만 도는 줄에 모아 한 번에 넘긴다. 멈추면 위치를 모두 뺀다
  const [located, copies] = await Promise.all([
    probes.length > 0 ? probeInTime(probes) : [],
    copyStatesOf(db && copyPointer ? copyProbesFor(db, refsById, copyPointer) : []),
  ]);
  if (located === undefined) return new Map();
  const jobs = jobStatesFor(db, refsById);
  const out = new Map<string, RecallAttachment[]>();
  for (const [id, refs] of refsById) {
    out.set(id, buildAttachmentViews(refs, states, copies, jobs.transcriptions.get(id), jobs));
  }
  return out;
}
