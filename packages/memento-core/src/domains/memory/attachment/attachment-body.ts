/**
 * 첨부 덩어리 본문과 origin_source 기록 (#1937 단계 2, spec 4.3, 9.1).
 * 호출자 설명과 서버 변환 글을 다른 머리 줄 아래 두고, 경로와 파일 이름은 본문에 넣지 않는다.
 */

import type { AttachmentKind } from './attachment-converter.js';
import type { DescriptionErrorCode, TranscriptionErrorCode } from './attachment-errors.js';
import { visibleForm } from './attachment-path-chars.js';
import { SERVER_LINE_GUARDS, SERVER_LINE_HEADS } from '../../../shared/utils/server-line-heads.js';

/** origin_source.attachments 의 한 항목. 대체 자동 적용 제외와 조회 경로의 근거다 */
export interface OriginAttachment {
  kind: AttachmentKind;
  sha256: string;
  size_bytes: number;
  /** 받는 폴더 기준 상대 경로, '/' 구분 */
  path: string;
  converter: string;
  caller_description: boolean;
  /** 그림 설명 상태 (spec 21.5). 작업을 만들지 않은 그림에는 아래 네 칸이 없다 */
  described?: 'queued' | 'done' | 'failed';
  /** 설명 명령 표시 '<명령 이름>#<12자>' */
  describer?: string;
  describe_error?: DescriptionErrorCode;
  /** 작업 id. 일꾼이 이 값으로 항목을 찾는다 */
  describe_job?: string;
  /** 보관을 켠 설치에서만. 복사본을 두었는가 (spec 10.4) */
  stored?: boolean;
}

/**
 * origin_source.attachments 의 소리 항목(19.1). 받아쓴 글은 기억 본문에만 있고 여기에는 상태만 둔다.
 * converter 는 넣을 때의 명령, 끝날 때 실제로 돌린 명령('stt:<명령 이름>#<12자>')이다
 */
export interface OriginAudioAttachment {
  kind: 'audio';
  sha256: string;
  size_bytes: number;
  path: string;
  duration_ms: number;
  converter: string;
  caller_description: boolean;
  transcription: 'queued' | 'done' | 'failed';
  transcription_error?: TranscriptionErrorCode;
  /** 보관을 켠 설치에서만. 복사본을 두었는가 (spec 10.4) */
  stored?: boolean;
}

/** 응답의 첨부에 싣는 복사본 칸. 보관을 끈 설치에는 없다 (spec 10.1) */
export interface StoredSummary {
  stored?: boolean;
  stored_notice?: string;
}

const NOT_STORED_NOTICE = '파일이 보관 상한보다 커서 복사본을 만들지 않았습니다. 원본은 받는 폴더에 있습니다';

export function storedSummaryOf(stored: boolean | undefined): StoredSummary {
  if (stored === undefined) return {};
  return stored ? { stored } : { stored, stored_notice: NOT_STORED_NOTICE };
}

/** 다시 확인된 기억의 응답. 이번 파일이 상한을 넘었어도 그 기억에 앞서 둔 복사본(sources)이 있으면 stored 다 */
export function withStoredSources<T extends { sha256: string }>(summaries: readonly T[], sources: ReadonlySet<string>): T[] {
  return summaries.map((s) => (sources.has(s.sha256) ? { ...s, stored: true, stored_notice: undefined } : s));
}


export interface ConvertedAttachment {
  kind: AttachmentKind;
  sha256: string;
  sizeBytes: number;
  relPath: string;
  converter: string;
  text: string;
  emptyPages?: number;
  ocrPages?: { read: number; missing: number };
  /** 글자 인식 줄 규칙이 버린 줄 수 (spec 20.10) */
  ocrDroppedLines?: number;
  /** 그림 줄 거르기가 버린, 글자나 숫자가 든 줄 수 (spec 4.4) */
  imageDroppedLines?: number;
  description?: string;
  /** 이 그림에 만들 그림 설명 작업. describer 는 명령 표시 */
  describe?: { jobId: string; describer: string };
  /** 자식이 이미 잘라 보냈다(공백 정리 뒤 예산 안이어도 잘린 것으로 표시한다) */
  sourceTruncated?: boolean;
  /** 복사본을 두었는가. 보관을 끈 설치에는 없다 */
  stored?: boolean;
}

export interface AttachmentSummary extends StoredSummary {
  index: number;
  kind: AttachmentKind;
  sha256: string;
  size_bytes: number;
  converter: string;
  text_chars: number;
  text_truncated: boolean;
  description_chars: number;
  /** PDF 쪽 글자 읽기를 시도했을 때만. read + missing 은 글 층이 없거나 짧은 그림 쪽 수 (spec 20.5, 20.10) */
  ocr_pages?: { read: number; missing: number };
  /** ocr_pages 와 함께만. 글자 인식 줄 규칙이 버린 줄 수, 글 층과 겹쳐 뺀 줄은 세지 않는다 (spec 20.10) */
  ocr_dropped_lines?: number;
  /** 그림에서 줄을 버렸을 때만. 안내는 호출자 설명도 그림 설명 작업도 없을 때만 (spec 4.4) */
  image_dropped_lines?: number;
  image_dropped_notice?: string;
  /** 서버가 나중에 그림 설명을 채운다 (spec 21.5) */
  described?: 'queued';
}

const KIND_LABEL: Record<AttachmentKind, string> = { image: '그림', pdf: 'PDF' };
const HEADS = SERVER_LINE_HEADS;
const IMAGE_DROPPED_NOTICE = '글자 인식이 믿기 어려운 줄을 버렸습니다. 원문을 확인하거나 설명(description)을 붙여 주십시오. 설명은 새로 첨부할 때만 붙으며 응답의 memory_id 기억은 그대로 남습니다.';
/** \n 처럼 줄을 바꾸는 다른 문자. 남겨 두면 머리 줄 모양이 줄 처음에 오지 않은 척 숨는다 */
const OTHER_LINE_BREAKS = /\r\n?|[\u2028\u2029\u0085]/g;

function quoteHeaderLines(text: string): string {
  return text.replace(OTHER_LINE_BREAKS, '\n').split('\n').map((line) => {
    // 서버가 만드는 줄 머리(본문, 조회 줄, 부분 대체 줄) 모두와 눈으로 읽히는 꼴로 비교한다. 「[첨부」 는 뒤에 숫자가 와야 머리로 본다
    const visible = visibleForm(line);
    return SERVER_LINE_GUARDS.some((guard) => guard.test(visible)) ? `> ${line}` : line;
  }).join('\n');
}

/** UTF-16 대리 쌍 가운데에서 자르지 않는다 */
function sliceWhole(text: string, end: number): string {
  const code = text.charCodeAt(end - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? end - 1 : end);
}

/** 줄 안 공백을 하나로, 줄 끝 공백과 빈 줄 셋 이상을 줄인다 */
export function tidyConvertedText(text: string): string {
  return text
    .replace(OTHER_LINE_BREAKS, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function textHeader(converter: string): string {
  return converter.startsWith('pdf-text:') ? HEADS.pdfText.render(converter) : HEADS.ocrText.render(converter);
}

/**
 * 첨부 덩어리들을 만든다. 예산은 호출자 설명과 변환 글을 함께 센다. 설명은 모양 검증에서 이미 길이를 막아 자르지 않고,
 * 변환 글이 남은 몫을 앞 첨부부터 쓴다. 넘치면 뒤 첨부부터 잘리고 「(이하 생략)」이 붙는다 (spec 4.3).
 */
export function buildAttachmentBlocks(
  items: ConvertedAttachment[],
  budgetChars: number,
  /** 덩어리 번호. 소리와 섞인 호출에서 호출 안 자리를 쓴다. 없으면 1부터 */
  indexes: readonly number[] = items.map((_, i) => i + 1),
): { body: string; blocks: string[]; summaries: AttachmentSummary[]; origin: OriginAttachment[] } {
  let remaining = budgetChars - items.reduce((sum, item) => sum + (item.description?.length ?? 0), 0);
  const blocks: string[] = [];
  const summaries: AttachmentSummary[] = [];
  items.forEach((item, i) => {
    const full = tidyConvertedText(item.text);
    const take = Math.max(0, Math.min(full.length, remaining));
    remaining -= take;
    const text = sliceWhole(full, take);
    const truncated = text.length < full.length || !!item.sourceTruncated;
    const lines = [HEADS.attachmentBlock.render(indexes[i]!, KIND_LABEL[item.kind])];
    if (item.description) lines.push(HEADS.callerDescription.render(), quoteHeaderLines(item.description));
    if (full) lines.push(textHeader(item.converter), quoteHeaderLines(text) + (truncated ? `${text ? '\n' : ''}${HEADS.truncated.render()}` : ''));
    if (item.ocrPages) lines.push(HEADS.ocrPages.render(item.ocrPages.read + item.ocrPages.missing, item.ocrPages.read));
    else if (item.emptyPages) lines.push(HEADS.emptyPages.render(item.emptyPages));
    if (item.describe) lines.push(HEADS.descriptionPending.render());
    lines.push(HEADS.sha256.render(item.sha256));
    blocks.push(lines.join('\n'));
    summaries.push({
      index: indexes[i]!,
      kind: item.kind,
      sha256: item.sha256,
      size_bytes: item.sizeBytes,
      converter: item.converter,
      text_chars: text.length,
      text_truncated: truncated,
      description_chars: item.description?.length ?? 0,
      ...(item.ocrPages ? { ocr_pages: item.ocrPages, ocr_dropped_lines: item.ocrDroppedLines ?? 0 } : {}),
      ...(item.imageDroppedLines
        ? { image_dropped_lines: item.imageDroppedLines, ...(item.description || item.describe ? {} : { image_dropped_notice: IMAGE_DROPPED_NOTICE }) }
        : {}),
      ...(item.describe ? { described: 'queued' as const } : {}),
      ...storedSummaryOf(item.stored),
    });
  });
  const origin = items.map((item) => ({
    kind: item.kind,
    sha256: item.sha256,
    size_bytes: item.sizeBytes,
    path: item.relPath,
    converter: item.converter,
    caller_description: !!item.description,
    ...(item.describe ? { described: 'queued' as const, describer: item.describe.describer, describe_job: item.describe.jobId } : {}),
    ...(item.stored === undefined ? {} : { stored: item.stored }),
  }));
  return { body: blocks.join('\n\n'), blocks, summaries, origin };
}

const AUDIO_LABEL = '소리';
/** 서버가 만든 소리 덩어리 머리. 숫자는 보지 않는다(작업 행이 순번을 모른다, 19.1 규칙 4) */
const AUDIO_BLOCK_HEAD = /^\[첨부 \d+: 소리, 원본은 받는 폴더에\]$/;
/** 서버가 만든 그림 덩어리 머리 */
const IMAGE_BLOCK_HEAD = /^\[첨부 \d+: 그림, 원본은 받는 폴더에\]$/;
/** 서버가 만든 첨부 덩어리 머리(종류 무관). 호출자 설명과 변환 글 속 흉내 줄은 「> 」 로 막혀 여기에 걸리지 않는다 */
const BLOCK_HEAD = /^\[첨부 (\d+): [^\]]+, 원본은 받는 폴더에\]$/;

/** 만들 때의 소리 덩어리(19.1 규칙 4). 받아쓴 글 자리에는 「받아쓰기: 받아쓰는 중」 줄이 들어간다 */
export function buildAudioBlock(index: number, audio: { sha256: string; description?: string }): string {
  const lines = [HEADS.attachmentBlock.render(index, AUDIO_LABEL)];
  if (audio.description) lines.push(HEADS.callerDescription.render(), quoteHeaderLines(audio.description));
  lines.push(HEADS.transcriptionPending.render(), HEADS.sha256.render(audio.sha256));
  return lines.join('\n');
}

/** 명령이 낸 글을 예산 안으로 자르고 넘치면 「(이하 생략)」 을 붙인다. 서버 머리 모양 줄은 「> 」 로 막는다 */
function renderTrimmedText(text: string, budgetChars: number): string {
  const full = tidyConvertedText(text);
  const kept = sliceWhole(full, Math.max(0, Math.min(full.length, budgetChars)));
  const truncated = kept.length < full.length;
  return quoteHeaderLines(kept) + (truncated ? `${kept ? '\n' : ''}${HEADS.truncated.render()}` : '');
}

/** 받아쓴 글 줄. 예산은 만들 때 작업 행에 적어 둔 값(text_budget)이다 */
export function renderTranscribedLines(converter: string, text: string, budgetChars: number): string {
  return `${HEADS.transcriptionText.render(converter)}\n${renderTrimmedText(text, budgetChars)}`;
}

export function renderTranscriptionFailure(code: TranscriptionErrorCode): string {
  return HEADS.transcriptionFailed.render(code);
}

/** 그림 설명 글의 상한(spec 21.5). 작업마다 글자 예산에서 이만큼을 먼저 뗀다 */
export const DESCRIPTION_MAX_CHARS = 1000;

export function renderDescribedLines(describer: string, text: string): string {
  return `${HEADS.descriptionText.render(describer)}\n${renderTrimmedText(text, DESCRIPTION_MAX_CHARS)}`;
}

export function renderDescriptionFailure(code: DescriptionErrorCode): string {
  return HEADS.descriptionFailed.render(code);
}

/** 자리 줄만 든 그림 덩어리. 그 사이 본문이 바뀌어 자리가 없을 때 끝에 붙인다 */
export function buildDescribedImageBlock(index: number, sha256: string): string {
  return [HEADS.attachmentBlock.render(index, KIND_LABEL.image), HEADS.descriptionPending.render(), HEADS.sha256.render(sha256)].join('\n');
}

/**
 * 본문에서 「원본 sha256: <sha256>」 줄이 바로 뒤따르는 자리 줄(pending) 가운데 마지막 것을 replacement 로 바꾼다.
 * 그 줄 위의 가장 가까운 덩어리 머리가 kindHead 여야 한다. 한 기억에 덩어리가 여럿이어도(제자리 갱신) 이 작업의 자리만 고른다.
 * 호출자 글은 첨부 덩어리보다 앞에 놓여, 뒤에서부터 찾으면 그 흉내를 지나친다. 자리가 없으면 null(부르는 쪽이 끝에 붙인다)
 */
function replacePendingLine(body: string, sha256: string, pending: string, kindHead: RegExp, replacement: string): string | null {
  const lines = body.split('\n');
  const shaLine = HEADS.sha256.render(sha256);
  for (let i = lines.length - 2; i >= 0; i--) {
    if (lines[i] !== pending || lines[i + 1] !== shaLine) continue;
    let head = i - 1;
    while (head >= 0 && !BLOCK_HEAD.test(lines[head]!)) head--;
    if (head < 0 || !kindHead.test(lines[head]!)) continue;
    lines.splice(i, 1, replacement);
    return lines.join('\n');
  }
  return null;
}

/** 소리 덩어리의 「받아쓰기: 받아쓰는 중」 줄을 바꾼다(19.1 규칙 4) */
export function replaceTranscriptionLine(body: string, sha256: string, replacement: string): string | null {
  return replacePendingLine(body, sha256, HEADS.transcriptionPending.render(), AUDIO_BLOCK_HEAD, replacement);
}

/** 그림 덩어리의 「그림 설명: 쓰는 중」 줄을 바꾼다(spec 21.5) */
export function replaceDescriptionLine(body: string, sha256: string, replacement: string): string | null {
  return replacePendingLine(body, sha256, HEADS.descriptionPending.render(), IMAGE_BLOCK_HEAD, replacement);
}

/** 본문의 첨부 덩어리 번호 가운데 가장 큰 것(없으면 0). 자리 줄이 없어 끝에 붙이는 소리 덩어리의 번호를 겹치지 않게 고른다 */
export function lastBlockIndex(body: string): number {
  let max = 0;
  for (const line of body.split('\n')) {
    const m = BLOCK_HEAD.exec(line);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max;
}

/**
 * 첫 첨부 덩어리 앞의 글(함께 적은 본문). 첨부마다 「원본 sha256」 줄이 그 뒤에 있을 때만 준다.
 * 하나라도 없으면 본문을 고쳐 쓴 기억이라 덩어리 글이 앞에 섞였는지 알 수 없어 null
 */
export function textBeforeBlocks(body: string, sha256s: readonly string[]): string | null {
  const lines = body.split('\n');
  const head = lines.findIndex((line) => BLOCK_HEAD.test(line));
  if (head < 0 || sha256s.length === 0) return null;
  const blockLines = new Set(lines.slice(head));
  if (!sha256s.every((sha256) => blockLines.has(HEADS.sha256.render(sha256)))) return null;
  return lines.slice(0, head).join('\n').trim();
}

/** 서버가 쓴 그림 설명의 첫 줄. 다른 글 속 흉내 줄은 「> 」 로 막혀 걸리지 않는다 */
const DESCRIPTION_LINE = /^그림 설명[:(]/;
const IMAGE_SHA_LINE = /^원본 sha256: [0-9a-f]{64}$/;

/**
 * 같은 요청인지 견줄 꼴(spec 21.2). 서버가 설명을 맡은 그림 덩어리는 머리, 「그림 설명: 쓰는 중」, sha256 세 줄만 남긴다.
 * 설명은 나중에 채워지고, 글자 인식은 시간 상한에 걸리면 비어 같은 그림도 부를 때마다 다르기도 하다. 다른 덩어리와 덩어리 밖은 그대로다
 */
export function sameRequestForm(body: string): string {
  const out: string[] = [];
  let inImage = false;
  let described = false;
  /** 지금 덩어리에서 머리 다음 줄이 out 에 놓일 자리 */
  let start = 0;
  for (const line of body.split('\n')) {
    if (BLOCK_HEAD.test(line)) {
      inImage = IMAGE_BLOCK_HEAD.test(line);
      described = false;
      start = out.length + 1;
    } else if (inImage && DESCRIPTION_LINE.test(line)) {
      described = true;
    } else if (inImage && IMAGE_SHA_LINE.test(line)) {
      if (described) out.splice(start, out.length - start, HEADS.descriptionPending.render());
      inImage = false;
    }
    out.push(line);
  }
  return out.join('\n');
}

function attachmentsOf(originSource: string | null | undefined): OriginAttachment[] {
  if (!originSource) return [];
  try {
    const parsed = JSON.parse(originSource) as { attachments?: unknown };
    return Array.isArray(parsed.attachments) ? (parsed.attachments as OriginAttachment[]) : [];
  } catch {
    return [];
  }
}

/**
 * 제자리 갱신이 origin_source 를 새 값으로 덮어도 옛 첨부 기록이 남게 합친다 (spec 4.2).
 * 같은 항목은 sha256 과 path 가 모두 같은 것이고 새 값을 쓰되 caller_description 은 둘 중 하나라도 true 면 true.
 * 복사본의 행은 기억과 원본 sha256 마다 하나라, 한쪽이라도 복사본을 두었으면 같은 sha256 의 항목은 모두 stored 다 (spec 10.5)
 */
export function mergeOriginAttachments(previous: string | null | undefined, next: string): string {
  const old = attachmentsOf(previous);
  if (old.length === 0) return next;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(next) as Record<string, unknown>;
  } catch {
    return next;
  }
  const merged = [...attachmentsOf(next)];
  for (const item of old) {
    // 한 호출에 같은 그림이 둘이면 작업도 둘이다. 하나로 합치면 남은 작업이 제 항목을 찾지 못한다
    const same = merged.find((m) => m.sha256 === item.sha256 && m.path === item.path
      && !(m.describe_job && item.describe_job && m.describe_job !== item.describe_job));
    if (same) same.caller_description ||= item.caller_description;
    else merged.push(item);
  }
  const stored = new Set([...old, ...merged].filter((a) => a.stored).map((a) => a.sha256));
  for (const item of merged) if (stored.has(item.sha256)) item.stored = true;
  return JSON.stringify({ ...parsed, attachments: merged });
}
