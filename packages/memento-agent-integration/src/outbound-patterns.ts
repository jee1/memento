/**
 * 보내는 글에만 쓰는 규칙. 저장할 때 쓰는 규칙(text-redaction.ts)에 번호의 모양을 더한다.
 *
 * 저장된 글은 바뀌지 않으므로, 앞뒤에 글자나 기호가 붙은 모양까지 넓게 본다.
 */
import { JOINER, NOT_AFTER_JOB_ID, type ReplaceNumbers } from './number-patterns.js';
import { mapEntries, plainMark, redactValue, redactWith, type Mark } from './text-redaction.js';

const HYPHEN = String.raw`\-\u2010-\u2015\u2212\uff0d`;
const GAP = String.raw`[ \t\u00a0${JOINER}]`;
const BREAK = String.raw`(?:${GAP}?[${HYPHEN}._]${GAP}?|\)${GAP}?|${GAP})`;
const DASH = String.raw`${GAP}?[${HYPHEN}]${GAP}?`;
const COUNTRY = String.raw`(?:(?:\+|00)82${BREAK}?|82${BREAK}|82(?=10\d{8}(?!\d)))(?:\(0\)${GAP}?|0)?`;
const NOT_AFTER_KOREAN_JOB_ID = String.raw`(?<!(?:주문|작업|접수|송장|실행|빌드)\s?번호(?:는|은)?[\s:#=]{0,3})`;
/** 하이픈으로 나눈 번호. `1.010-2468-1357` 처럼 목록 번호에 붙어도 소수가 아니다. */
const HYPHENATED = String.raw`(?:0\d{1,2}[${HYPHEN}]\d{3,4}|\d{6})[${HYPHEN}]\d{4}`;
/** 숫자의 가운데, 소수점과 `0x` 뒤에서는 시작하지 않는다. */
const NUMBER_START = String.raw`(?<!\d)(?:(?<!\d\.)|(?<=(?<![\w.])\d{1,2}\.)(?=${HYPHENATED}))(?<!\b0x)`;
const RESIDENT = String.raw`\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])${DASH}[1-8]\d{6}`;
const PERSONAL = String.raw`(?:${COUNTRY}1[016789]|01[016789]|070|050\d)(?:${BREAK}\d{3,4}${BREAK}\d{4}|${BREAK}?\d{4}${BREAK}?\d{4})`;
const OLD_PERSONAL = String.raw`01[16789][${HYPHEN}]\d{7}`;
/** 날짜와 겹치는 모양이라 둘째 구분까지 있거나 괄호를 쓴 것만 본다. */
const REGION = String.raw`(?:2|[3-6][1-5]|50\d|80)`;
/** `82.` 뒤에 숫자가 여섯 자리 이상 이어지면 소수다. */
const REGIONAL = String.raw`(?!82\.\d{6})${COUNTRY}${REGION}${BREAK}?\d{3,4}${BREAK}?\d{4}`
  + String.raw`|(?<!\d[-/:])0${REGION}(?:(?:${DASH}|${GAP})\d{3,4}${DASH}\d{4}|\)${GAP}?\d{3,4}(?:${DASH}|${GAP})?\d{4}|\.\d{3,4}\.\d{4})`;
/** 숫자가 섞인 식별자. 안쪽의 숫자를 보지 않고 통째로 지나간다. */
const IDENTIFIER = String.raw`(?<![A-Za-z0-9])(?:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|(?=[0-9]*[a-f])[0-9a-f]{16,})(?![A-Za-z0-9])`;
// eslint-disable-next-line security/detect-non-literal-regexp -- 이 파일의 고정 상수 조각만 잇는다
const OUTBOUND_NUMBER = new RegExp(
  `(?<id>${IDENTIFIER})|${NOT_AFTER_JOB_ID}${NOT_AFTER_KOREAN_JOB_ID}${NUMBER_START}(?:${PERSONAL}|${OLD_PERSONAL}|(?<resident>${RESIDENT})|${REGIONAL})(?!\\d)`, 'gi',
);

const replaceNumbers: ReplaceNumbers = (text, change) =>
  text.replace(OUTBOUND_NUMBER, (match: string, id: string | undefined, resident: string | undefined) =>
    id === undefined ? change(match, resident === undefined ? 'PHONE' : 'CREDENTIAL') : match);

const maskNumbers = (text: string): string => replaceNumbers(text, (value, rule) => plainMark({ rule, value }));

/** 보낼 글 하나를 가린다. */
export function redactOutboundText(text: string): string {
  return redactOutboundWith(text, plainMark);
}

export function redactOutboundWith(text: string, mark: Mark): string {
  return redactWith(text, mark, replaceNumbers);
}

/** 보낼 JSON 값을 이름과 글 규칙으로 함께 가린다. 모양과 순서는 그대로다. */
export function redactOutboundStructured(value: unknown): unknown {
  return redactNumbersIn(redactValue(value, new Map(), undefined, replaceNumbers));
}

/** 식별자 칸과 칸의 이름은 글 규칙을 거치지 않으므로 번호를 따로 본다. */
function redactNumbersIn(value: unknown): unknown {
  if (typeof value === 'string') return maskNumbers(value);
  if (Array.isArray(value)) return value.map(redactNumbersIn);
  if (typeof value !== 'object' || value === null) return value;
  return mapEntries(value, maskNumbers, redactNumbersIn);
}
