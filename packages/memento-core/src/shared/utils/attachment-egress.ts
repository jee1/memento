/**
 * 첨부에서 나온 글(그림 설명, 받아쓰기, 글자 인식, PDF 글)을 밖의 모델로 보내지 않는 관문 (#1937).
 *
 * 게이트, 관계, 군집, 요약, 대체 판정기는 `OutboundText` 만 받는다. 그 타입은 이 파일만 만들어서, 기억 본문을 그대로 넘기면 컴파일이 깨진다.
 * 전송 층과 절차 추출기는 아무 글이나 받는다. 모델을 부르는 파일은 `test/architecture/outbound-model-callers.spec.ts` 가 목록으로 지킨다.
 * 표시(origin_source.attachments)는 보내기 직전에 DB 에서 다시 읽는다. 후보를 고른 뒤에 설명이 채워지거나 첨부가 붙어도 막힌다.
 */
import { realpathSync } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { mementoConfig } from '../config/index.js';
import { MEMORY_ID_BODY } from '../validation/memory-id.js';
import { namesStoredCopy } from './stored-copy-name.js';

declare const outboundBrand: unique symbol;

/** 밖의 모델에 보내도 되는 기억 본문 */
export type OutboundText = string & { readonly [outboundBrand]: true };
export type Outbound<T extends { content: string }> = T & { content: OutboundText };

export interface OutboundSplit<T extends { content: string }> {
  sendable: Array<Outbound<T>>;
  withheld: T[];
}

/**
 * 서버가 첨부 덩어리에 쓰는 줄(SERVER_LINE_HEADS 의 attachmentBlock, descriptionText, sha256). 첨부 표시가 없는 기억에
 * 덩어리가 옮겨 적힌 경우를 잡는다. 한 줄로 이어 붙인 글도 있어 줄 처음만 보지 않는다.
 */
const ATTACHMENT_LINES = [
  /\[첨부 \p{Nd}+: [^\]\n]{1,40}, 원본은 받는 폴더에\]/u,
  /그림 설명\(모델이 씀,/u,
  /원본 sha256: [0-9a-f]{64}/u,
];

// eslint-disable-next-line security/detect-non-literal-regexp -- 코드에 적힌 상수다
const MEMORY_IDS = new RegExp(MEMORY_ID_BODY, 'g');

export function holdsAttachmentLines(text: string): boolean {
  return ATTACHMENT_LINES.some((line) => line.test(text));
}

/**
 * 서버 표시 경계의 위치 줄(SERVER_LINE_HEADS 의 injectionAttachment, memoryAttachment). `memory_injection` 결과에는 기억 id 가 없어
 * 도구 기록에 이 줄이 있으면 첨부 기억을 읽은 것으로 본다. 도구 결과가 글 안의 JSON 이면 따옴표 앞에 역슬래시가 붙는다.
 * 가져온 id 는 따옴표 안에 있고 공백이 들기도 한다
 */
const LOCATION_LINE = /기억 (?:\S{1,200} |\\{0,8}"[^\n]{1,600}?" )?첨부 \p{Nd}+(?: \([^)\n]{1,40}\))?: \\{0,8}"/u;

export function holdsLocationLine(text: string): boolean {
  return LOCATION_LINE.test(text);
}

/**
 * 받는 폴더 뒤에 오는 첨부 파일 이름. JSON 글자열의 한 줄 안에서만 이어진다. 확장자 뒤에 한글 조사가 붙은 글(「a.jpg를 읽고」)도 센다.
 * 첨부는 앞 바이트로 종류를 정해 확장자가 없거나 드문 파일도 받는데, 그런 이름은 알아보지 못한다
 */
const FILE_IN_FOLDER = /^\/(?!\s)(?:\\["\\]|[^"\\]){1,1000}?\.(?:jpe?g|jpe|jfif|png|gif|webp|bmp|tiff?|hei[cf]|avif|pdf|m4[abv]|mp[34]|mpga|mov|3gp|wav|og[ga]|opus|flac|webm|aac)(?![a-z0-9_])/i;

/**
 * 복사본 보관 폴더(attachment-store.ts 의 resolveStoreRoot 와 같은 자리). 보관을 끈 뒤에도 앞서 둔 복사본이 남아 설정과 상관없이 본다.
 * 적힌 경로와 실제 경로를 모두 준다. DB 경로에 링크가 끼면 복사본은 실제 DB 파일 옆에 있다
 */
function storeFolders(): string[] {
  const configured = mementoConfig.attachmentStoreDir;
  if (configured) return writtenAndReal(configured);
  return writtenAndReal(mementoConfig.dbPath).map((db) => path.join(path.dirname(db), 'attachments'));
}

/** 한 번 푼 실제 경로. 도구 기록마다 다시 풀면 보관 디스크가 멈춘 동안 이 동기 조회가 서버를 세운다 */
const realPaths = new Map<string, string>();

function writtenAndReal(target: string): string[] {
  const written = path.resolve(target);
  let real = realPaths.get(written);
  if (real === undefined) {
    try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- 보관 폴더와 DB 경로는 env 설정에서 온다
      real = realpathSync(written);
    } catch {
      // 아직 없으면 적힌 경로만 본다. 생긴 뒤에 다시 푼다
      return [written];
    }
    realPaths.set(written, real);
  }
  return [...new Set([written, real])];
}

/**
 * 도구 입력(JSON)이 받는 폴더나 복사본 보관 폴더 안의 첨부 파일을 가리키는가. 세션 시작 주입과 훅이 준 위치는 도구 기록에 남지 않아,
 * 그 위치로 원본을 연 자취를 이 경로로 안다. 폴더 이름만 나오는 ls, 문서, 설정은 세지 않는다.
 * 복사본은 서버가 지은 경로 꼴로도 안다
 */
export function opensInboxFile(inputJson: string): boolean {
  return namesStoredCopy(inputJson) || [mementoConfig.attachmentInboxHostDir, mementoConfig.attachmentInboxDir, ...storeFolders()].some((dir) => {
    const folder = dir ? JSON.stringify(path.normalize(dir).replace(/\/+$/, '')).slice(1, -1) : '';
    if (!folder) return false;
    for (let at = inputJson.indexOf(folder); at >= 0; at = inputJson.indexOf(folder, at + 1)) {
      if (FILE_IN_FOLDER.test(inputJson.slice(at + folder.length, at + folder.length + 2100))) return true;
    }
    return false;
  });
}

/** 첨부 칸이 있거나, 읽을 수 없는데 그 낱말이 보이면 첨부 기억으로 본다 */
export function marksAttachments(originSource: string | null): boolean {
  if (!originSource?.includes('"attachments"')) return false;
  try {
    const parsed = JSON.parse(originSource) as { attachments?: unknown } | null;
    return parsed?.attachments != null;
  } catch {
    return true;
  }
}

function parsedOrigin(originSource: string | null | undefined): { tool?: unknown; context?: unknown } | null {
  if (!originSource) return null;
  try {
    const parsed: unknown = JSON.parse(originSource);
    return parsed !== null && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

interface OriginContext {
  /** 수면 통합이 만든 시맨틱의 근거 기억. 요약은 머리 줄 없이 풀어 쓴 글이라 근거를 봐야 첨부에서 왔는지 안다 */
  source_episodic_ids?: unknown;
  /** true: 첨부 글이 옮겨졌는데 그것을 알려 주던 근거 기억이나 도구 이름이 사라진 기억. false: 도구 기록을 보고 첨부 글이 없다고 정한 세션 요약 */
  from_attachment?: unknown;
}

function contextOf(originSource: string | null | undefined): OriginContext {
  if (!originSource?.includes('"source_episodic_ids"') && !originSource?.includes('"from_attachment"')) return {};
  const context = parsedOrigin(originSource)?.context;
  return context !== null && typeof context === 'object' ? context : {};
}

function sourceEpisodicIds(originSource: string | null | undefined): string[] {
  const ids = contextOf(originSource).source_episodic_ids;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
}

function withContext(originSource: string, added: OriginContext): string {
  const parsed = parsedOrigin(originSource) ?? {};
  const context = parsed.context !== null && typeof parsed.context === 'object' ? parsed.context : {};
  return JSON.stringify({ ...parsed, context: { ...context, ...added } });
}

/** 비지 않은 첨부 칸이 글에 있는가. 도구 결과가 글 안의 JSON 이면 따옴표 앞에 역슬래시가 붙는다 */
export function namesAttachmentField(text: string): boolean {
  return /attachments\\{0,8}"\s{0,8}:(?!\s{0,8}(?:null|\[\s{0,8}\]))/.test(text);
}

/**
 * 에이전트 세션 요약은 도구 호출의 입력과 결과를 그대로 이어 붙인다. `remember` 입력의 첨부 설명에는 머리 줄이 없어 첨부 칸 이름으로 찾는다.
 * 저장할 때 도구 기록을 보고 from_attachment 를 적은 요약은 그 답을 따른다. 이 검사는 그 전에 만든 요약을 위한 것이다
 */
function isSessionSummaryWithAttachments(row: OriginRow): boolean {
  return (namesAttachmentField(row.content) || holdsLocationLine(row.content)) && parsedOrigin(row.originSource)?.tool === 'agent-session-summary'
    && contextOf(row.originSource).from_attachment !== false;
}

function carriesAttachmentText(row: OriginRow): boolean {
  return marksAttachments(row.originSource) || holdsAttachmentLines(row.content)
    || contextOf(row.originSource).from_attachment === true || isSessionSummaryWithAttachments(row);
}

interface OriginRow {
  id: string;
  originSource: string | null;
  content: string;
}

function readOrigins(db: Database.Database, ids: readonly string[]): Map<string, OriginRow> {
  if (ids.length === 0) return new Map();
  const rows = db
    .prepare('SELECT id, origin_source AS originSource, content FROM memory_item WHERE id IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(ids)) as OriginRow[];
  return new Map(rows.map((row) => [row.id, row]));
}

/** 첨부에서 나온 글을 든 기억의 id. 요약은 근거 기억까지 본다. 켜고 끄는 설정과 무관하고, DB 에 없는 id 는 넣지 않는다 */
function attachmentMemoryIds(db: Database.Database, origins: ReadonlyMap<string, OriginRow>): Set<string> {
  const sourceIds = new Map([...origins.values()].map((row) => [row.id, sourceEpisodicIds(row.originSource)]));
  const sources = readOrigins(db, [...new Set([...sourceIds.values()].flat())]);
  const holds = (row: OriginRow | undefined): boolean => row !== undefined && carriesAttachmentText(row);
  return new Set([...origins.values()]
    .filter((row) => holds(row) || sourceIds.get(row.id)?.some((id) => holds(sources.get(id))))
    .map((row) => row.id));
}

/** 물어본 기억 가운데 첨부 글을 든 것 */
export function attachmentMemoriesAmong(db: Database.Database, ids: readonly string[]): Set<string> {
  return attachmentMemoryIds(db, readOrigins(db, ids));
}

export function memoryCarriesAttachmentText(db: Database.Database, id: string): boolean {
  return attachmentMemoriesAmong(db, [id]).size > 0;
}

/** 글에 id 가 나온 기억 가운데 첨부 글을 들었거나, 영구 삭제되기 전에 들었던 것이 있는가 */
export function namesAttachmentMemory(db: Database.Database, texts: readonly string[]): boolean {
  const ids = [...new Set(texts.flatMap((text) => text.match(MEMORY_IDS) ?? []))];
  if (ids.length === 0) return false;
  return attachmentMemoriesAmong(db, ids).size > 0 || db
    .prepare(`SELECT 1 FROM memory_forgetting_event WHERE action = 'hard' AND memory_id IN (SELECT value FROM json_each(?))
      AND instr(metadata_json, '"from_attachment":true') > 0 LIMIT 1`)
    .get(JSON.stringify(ids)) !== undefined;
}

/** 첨부 글을 든 기억이 하나라도 있거나 있다가 영구 삭제됐는가. 읽은 기억의 내용을 모를 때, 첨부를 쓰지 않는 설치까지 막지 않으려고 본다 */
export function anyAttachmentMemory(db: Database.Database): boolean {
  return db
    .prepare(`SELECT 1 FROM memory_item WHERE instr(origin_source, '"attachments"') > 0 OR instr(origin_source, '"from_attachment":true') > 0
      UNION ALL SELECT 1 FROM memory_forgetting_event WHERE action = 'hard' AND instr(metadata_json, '"from_attachment":true') > 0 LIMIT 1`)
    .get() !== undefined;
}

export function markFromAttachment(originSource: string, fromAttachment = true): string {
  return withContext(originSource, { from_attachment: fromAttachment });
}

/**
 * 기억의 글을 다른 행에 옮기거나 고쳐 쓸 때 새 origin_source 에 첨부에서 왔다는 근거를 잇는다. 잇지 않으면 새 글이 관문을 지난다.
 * 덩어리 줄은 고쳐 쓰면서 사라지기도 해서 옛 행이 첨부 글을 든 것만으로 표시한다. next 에 첨부 칸이 그대로 있어도 표시한다.
 * 고친 본문에는 첨부 글이 덩어리 밖에 섞이기도 해서, 자동 주입이 덩어리만 빼면 새기 때문이다(spec 9.6)
 */
export function inheritAttachmentSources(db: Database.Database, previousId: string, next: string): string {
  const previous = readOrigins(db, [previousId]).get(previousId);
  if (!previous) return next;
  const inherited = sourceEpisodicIds(previous.originSource);
  const fromAttachment = contextOf(previous.originSource).from_attachment === true || carriesAttachmentText(previous);
  if (inherited.length === 0 && !fromAttachment) return next;
  return withContext(next, {
    ...(inherited.length > 0 ? { source_episodic_ids: [...new Set([...inherited, ...sourceEpisodicIds(next)])] } : {}),
    ...(fromAttachment ? { from_attachment: true } : {}),
  });
}

/** 첨부 기억을 지우기 전에 부른다. 지운 뒤에는 그 기억으로 만든 요약이 첨부에서 왔는지 알 길이 없어 요약에 적어 둔다 */
export function markSummariesOfAttachment(db: Database.Database, memoryId: string): void {
  const row = readOrigins(db, [memoryId]).get(memoryId);
  if (!row || !carriesAttachmentText(row)) return;
  const summaries = db
    .prepare(`SELECT id, origin_source AS originSource FROM memory_item WHERE instr(origin_source, '"source_episodic_ids"') > 0 AND instr(origin_source, ?) > 0`)
    .all(JSON.stringify(memoryId)) as Array<{ id: string; originSource: string }>;
  const update = db.prepare('UPDATE memory_item SET origin_source = ? WHERE id = ?');
  for (const summary of summaries) {
    if (sourceEpisodicIds(summary.originSource).includes(memoryId)) {
      update.run(markFromAttachment(summary.originSource), summary.id);
    }
  }
}

export interface AttachmentTrace {
  originSource: string | null;
  /** 첨부 글이 이 기억에 붙은 덩어리에만 있다. false 면 본문 어디에 섞였는지 알 수 없다 */
  blocksOnly: boolean;
}

/**
 * 첨부에서 나온 글이 든 기억을 id 별로 찾는다. 설정과 무관하다. 요약은 근거 기억 가운데 첨부 기억이 있으면 든 것으로 본다.
 * DB 에 없는 id 는 첨부 기억이었는지 알 수 없어 든 것으로 본다.
 */
export function traceAttachmentText(
  db: Database.Database,
  memories: ReadonlyArray<{ id: string; content: string }>,
): Map<string, AttachmentTrace> {
  const origins = readOrigins(db, memories.map((memory) => memory.id));
  const attachmentIds = attachmentMemoryIds(db, origins);
  const traces = new Map<string, AttachmentTrace>();
  for (const { id, content } of memories) {
    const originSource = origins.get(id)?.originSource ?? null;
    if (origins.has(id) && !attachmentIds.has(id) && !holdsAttachmentLines(content)) continue;
    // 다른 기억에서 옮겨 온 글이 섞였으면 덩어리만 빼서는 모자란다
    const moved = contextOf(originSource).from_attachment === true || sourceEpisodicIds(originSource).length > 0;
    traces.set(id, { originSource, blocksOnly: !moved && marksAttachments(originSource) });
  }
  return traces;
}

export function attachmentTextMayLeave(): boolean {
  return mementoConfig.attachmentTextEgress;
}

/** 질의도 본문과 같이 밖으로 나간다. 보낼 수 없으면 null 이고, 그때는 모델에 묻지 않는다 (#2157) */
export function outboundQuery(query: string): OutboundText | null {
  if (attachmentTextMayLeave() || !holdsAttachmentLines(query)) return query as OutboundText;
  return null;
}

/**
 * 밖의 모델에 보내도 되는 기억과 보내지 않는 기억을 가른다. 순서는 그대로다.
 * DB 에 없는 id 는 첨부 기억이었는지 알 수 없어 보내지 않는다. 요약은 근거 기억 가운데 첨부 기억이 있으면 보내지 않는다.
 */
export function splitOutbound<T extends { id: string; content: string }>(
  db: Database.Database,
  memories: readonly T[],
): OutboundSplit<T> {
  const split: OutboundSplit<T> = { sendable: [], withheld: [] };
  if (memories.length === 0) return split;
  if (attachmentTextMayLeave()) {
    split.sendable = memories as unknown as Array<Outbound<T>>;
    return split;
  }
  const traces = traceAttachmentText(db, memories);
  for (const memory of memories) {
    if (traces.has(memory.id)) split.withheld.push(memory);
    else split.sendable.push(memory as Outbound<T>);
  }
  return split;
}

/** `splitOutbound` 를 DB 에 묶은 것. DB 를 모르는 판정 코드에 넘긴다 */
export type OutboundFilter = <T extends { id: string; content: string }>(memories: readonly T[]) => Array<Outbound<T>>;

export function outboundFilter(db: Database.Database): OutboundFilter {
  return (memories) => splitOutbound(db, memories).sendable;
}

export interface OutboundRelationInput<T extends { id: string; content: string }> {
  source: Outbound<T>;
  existing: Array<Outbound<T>>;
}

/** 새 기억을 보낼 수 없거나 견줄 옛 기억이 남지 않으면 null. 이때 모델을 부르지 않는다 */
export function outboundRelationInput<T extends { id: string; content: string }>(
  outbound: OutboundFilter,
  source: T,
  existing: readonly T[],
): OutboundRelationInput<T> | null {
  const [sendableSource] = outbound([source]);
  if (!sendableSource) return null;
  const sendable = outbound(existing);
  return sendable.length > 0 ? { source: sendableSource, existing: sendable } : null;
}

/** 보내도 되는 기억만으로 만든 글(요약). 근거가 된 기억을 받아 두어 다른 글에 쓰지 못하게 한다 */
export function outboundTextFrom(text: string, _sources: ReadonlyArray<Outbound<{ content: string }>>): OutboundText {
  return text as OutboundText;
}
