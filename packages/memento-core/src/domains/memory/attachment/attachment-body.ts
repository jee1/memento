/**
 * 첨부 덩어리 본문과 origin_source 기록 (#1937 단계 2, spec 4.3, 9.1).
 * 호출자 설명과 서버 변환 글을 다른 머리 줄 아래 두고, 경로와 파일 이름은 본문에 넣지 않는다.
 */

import type { AttachmentKind } from './attachment-converter.js';
import { visibleForm } from './attachment-path-chars.js';

/** origin_source.attachments 의 한 항목. 대체 자동 적용 제외와 조회 경로의 근거다 */
export interface OriginAttachment {
  kind: AttachmentKind;
  sha256: string;
  size_bytes: number;
  /** 받는 폴더 기준 상대 경로, '/' 구분 */
  path: string;
  converter: string;
  caller_description: boolean;
}

export interface ConvertedAttachment {
  kind: AttachmentKind;
  sha256: string;
  sizeBytes: number;
  relPath: string;
  converter: string;
  text: string;
  emptyPages?: number;
  description?: string;
  /** 자식이 이미 잘라 보냈다(공백 정리 뒤 예산 안이어도 잘린 것으로 표시한다) */
  sourceTruncated?: boolean;
}

export interface AttachmentSummary {
  index: number;
  kind: AttachmentKind;
  sha256: string;
  size_bytes: number;
  converter: string;
  text_chars: number;
  text_truncated: boolean;
  description_chars: number;
}

const KIND_LABEL: Record<AttachmentKind, string> = { image: '그림', pdf: 'PDF' };
const TRUNCATED = '(이하 생략)';
/** 이 머리로 시작하는 줄이 설명이나 변환 글 안에 있으면 앞에 「> 」 를 붙여 머리 줄과 구분한다 */
/**
 * 머리 줄 모양. 공백과 보이지 않는 글자를 지운 꼴(visibleForm)에 맞춘다. 「[첨부」 는 뒤에 숫자가 와야 해서
 * 「[첨부파일] 계약서.pdf」 같은 보통 줄은 막지 않는다
 */
const HEADER_PATTERNS = [/^\[첨부\d/, /^호출자설명:/, /^글자인식\(/, /^글추출\(/, /^원본sha256:/, /^\(이하생략\)/, /^\(글층없는쪽/];
/** \n 처럼 줄을 바꾸는 다른 문자. 남겨 두면 머리 줄 모양이 줄 처음에 오지 않은 척 숨는다 */
const OTHER_LINE_BREAKS = /\r\n?|[\u2028\u2029\u0085]/g;

function quoteHeaderLines(text: string): string {
  return text.replace(OTHER_LINE_BREAKS, '\n').split('\n').map((line) => {
    // 눈으로 읽히는 꼴로 바꿔 비교한다. 보이지 않는 글자가 앞이나 사이에 끼어도, 전각 같은 닮은 글자여도 머리 줄로 본다
    const visible = visibleForm(line);
    return HEADER_PATTERNS.some((pattern) => pattern.test(visible)) ? `> ${line}` : line;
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
  return converter.startsWith('pdf-text:') ? `글 추출(${converter}):` : `글자 인식(${converter}):`;
}

/**
 * 첨부 덩어리들을 만든다. 예산은 호출자 설명과 변환 글을 함께 센다. 설명은 모양 검증에서 이미 길이를 막아 자르지 않고,
 * 변환 글이 남은 몫을 앞 첨부부터 쓴다. 넘치면 뒤 첨부부터 잘리고 「(이하 생략)」이 붙는다 (spec 4.3).
 */
export function buildAttachmentBlocks(
  items: ConvertedAttachment[],
  budgetChars: number,
): { body: string; summaries: AttachmentSummary[]; origin: OriginAttachment[] } {
  let remaining = budgetChars - items.reduce((sum, item) => sum + (item.description?.length ?? 0), 0);
  const blocks: string[] = [];
  const summaries: AttachmentSummary[] = [];
  items.forEach((item, i) => {
    const full = tidyConvertedText(item.text);
    const take = Math.max(0, Math.min(full.length, remaining));
    remaining -= take;
    const text = sliceWhole(full, take);
    const truncated = text.length < full.length || !!item.sourceTruncated;
    const lines = [`[첨부 ${i + 1}: ${KIND_LABEL[item.kind]}, 원본은 받는 폴더에]`];
    if (item.description) lines.push('호출자 설명:', quoteHeaderLines(item.description));
    if (full) lines.push(textHeader(item.converter), quoteHeaderLines(text) + (truncated ? `${text ? '\n' : ''}${TRUNCATED}` : ''));
    if (item.emptyPages) lines.push(`(글 층 없는 쪽 ${item.emptyPages}개는 빠짐)`);
    lines.push(`원본 sha256: ${item.sha256}`);
    blocks.push(lines.join('\n'));
    summaries.push({
      index: i + 1,
      kind: item.kind,
      sha256: item.sha256,
      size_bytes: item.sizeBytes,
      converter: item.converter,
      text_chars: text.length,
      text_truncated: truncated,
      description_chars: item.description?.length ?? 0,
    });
  });
  const origin = items.map((item) => ({
    kind: item.kind,
    sha256: item.sha256,
    size_bytes: item.sizeBytes,
    path: item.relPath,
    converter: item.converter,
    caller_description: !!item.description,
  }));
  return { body: blocks.join('\n\n'), summaries, origin };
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
    const same = merged.find((m) => m.sha256 === item.sha256 && m.path === item.path);
    if (same) same.caller_description ||= item.caller_description;
    else merged.push(item);
  }
  return JSON.stringify({ ...parsed, attachments: merged });
}
