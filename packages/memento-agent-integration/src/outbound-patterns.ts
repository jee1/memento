/**
 * 보내는 글에만 쓰는 규칙. 저장할 때 쓰는 규칙(text-redaction.ts)에 번호의 모양을 더한다.
 *
 * 저장된 글은 바뀌지 않으므로, 앞뒤에 글자나 기호가 붙은 모양까지 넓게 본다.
 */
import { JOINER, NOT_AFTER_JOB_ID, type ReplaceNumbers } from './number-patterns.js';
import { mapEntries, plainMark, redactValue, redactWith, type Mark } from './text-redaction.js';

const HYPHEN = String.raw`\-\u2010-\u2015\u2212\uff0d`;
const GAP = String.raw`[ \t\u00a0${JOINER}]`;
/** 번호를 나누는 빈칸은 두 개까지 본다. */
const GAPS = `${GAP}{1,2}`;
const MAYBE_GAPS = `${GAP}{0,2}`;
const BREAK = String.raw`(?:${MAYBE_GAPS}[${HYPHEN}._]${MAYBE_GAPS}|\)${MAYBE_GAPS}|${GAPS})`;
const DASH = String.raw`${MAYBE_GAPS}[${HYPHEN}]${MAYBE_GAPS}`;
const COUNTRY = String.raw`(?:(?:\+|00)82${BREAK}?|82${BREAK}|82(?=10\d{8}(?!\d)))(?:\(0\)${MAYBE_GAPS}|0)?`;
const NOT_AFTER_KOREAN_JOB_ID = String.raw`(?<!(?:주문|작업|접수|송장|실행|빌드)\s?번호(?:는|은)?[\s:#=]{0,3})`;
/** 하이픈으로 나눈 번호. `1.010-2468-1357` 처럼 목록 번호에 붙어도 소수가 아니다. */
const HYPHENATED = String.raw`(?:0\d{1,2}[${HYPHEN}]\d{3,4}|\d{6})[${HYPHEN}]\d{4}`;
/** 숫자의 가운데, 소수점과 `0x` 뒤에서는 시작하지 않는다. */
const NUMBER_START = String.raw`(?<!\d)(?:(?<!\d\.)|(?<=(?<![\w.])\d{1,2}\.)(?=${HYPHENATED}))(?<!\b0x)`;
const RESIDENT = String.raw`\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])${DASH}[1-8]\d{6}`;
const PERSONAL = String.raw`(?:${COUNTRY}1[016789]|01[016789]|070|050\d)(?:${BREAK}\d{3,4}${BREAK}\d{4}|${BREAK}?\d{4}${BREAK}?\d{4})`;
const OLD_PERSONAL = String.raw`01[16789][${HYPHEN}]\d{7}`;
/** 날짜에 이어진 숫자는 번호로 보지 않는다. 다른 번호의 끝 네 자리에 빗금으로 이어진 것은 번호다. */
const NOT_AFTER_DATE = String.raw`(?:(?<!\d[-/:])|(?<=(?:\d{3}[${HYPHEN}.) \t\u00a0${JOINER}]|\d{5})\d{4}\/))`;
/** 지역번호와 050x, 080 */
const AREA = '(?:2|[3-6][1-5])';
const SERVICE = String.raw`(?:50\d|80)`;
/** 날짜의 일이나 줄 머리의 목록 번호에 연도나 시각 둘이 이어지면 번호가 아니다. 앞의 글로 갈리지 않으면 번호로 본다. */
const YEAR = String.raw`(?:19|20)\d\d`;
const YEAR_OR_TIME = String.raw`(?:${YEAR}|[01]\d[0-5]\d|2[0-4][0-5]\d)`;
/** 지역번호 뒤의 국번은 2~9 로 시작한다. 0 이나 1 로 시작하고 뒤가 시각이나 연도면 `02 1030-1230` 같은 글이다. */
const EXCHANGE = String.raw`(?:[2-9]\d{2,3}|[01]\d{2,3}(?!(?:${DASH}|${GAPS})${YEAR_OR_TIME}(?!\d)))`;
const MONTH_NAME = 'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
const MONTH = String.raw`\b(?:${MONTH_NAME})\.?${GAP}|\d월${GAP}?|\b${YEAR}(?:\.|${GAP}){1,2}\d{1,2}(?:\.|${GAP}){1,2}`;
/** 같은 줄에서 바로 앞에 적은 `01) <연도> <연도>`. 이어지는 `02)` 는 목록 번호다. */
const FIRST_ITEM = String.raw`(?<!\d)01\)${GAPS}${YEAR}${GAPS}${YEAR}(?:[^\n\d,;/]{0,20}[,;/])?${MAYBE_GAPS}`;
const NOT_DAY_OR_ITEM = String.raw`(?!(?:(?<=${MONTH})02${GAPS}|(?<=(?:${MONTH})${GAP})02${GAP}{2})${YEAR_OR_TIME}(?:${DASH}|${GAPS})${YEAR_OR_TIME}(?!\d)|(?<=(?:^|\n)[ \t]{0,8}|${FIRST_ITEM})02\)${GAPS}${YEAR}${GAPS}${YEAR}(?!\d))`;
/** `82.` 뒤에 숫자가 여섯 자리 이상 이어지면 소수다. 0 으로 시작하는 번호는 날짜와 겹쳐 둘째 구분까지 있거나 괄호를 쓴 것만 본다. */
const REGIONAL = String.raw`(?!82\.\d{6})${COUNTRY}(?:${AREA}|${SERVICE})${BREAK}?\d{3,4}${BREAK}?\d{4}`
  + String.raw`|${NOT_AFTER_DATE}0(?:${AREA}${DASH}\d{3,4}${DASH}\d{4}`
  + String.raw`|${SERVICE}(?:(?:${DASH}|${GAPS})\d{3,4}(?:${DASH}|${GAPS})\d{4}|\)${MAYBE_GAPS}\d{3,4}(?:${DASH}|${GAPS})?\d{4}|\.\d{3,4}\.\d{4}))`
  + String.raw`|${NOT_AFTER_DATE}${NOT_DAY_OR_ITEM}0${AREA}(?:(?:${DASH}|${GAPS})${EXCHANGE}(?:${DASH}|${GAPS})\d{4}|\)${MAYBE_GAPS}${EXCHANGE}(?:${DASH}|${GAPS})?\d{4}|\.${EXCHANGE}\.\d{4})`;
/** 붙여 쓰거나 한쪽만 나눈 번호. 국번이 2~9 로 시작하는 것만 보고, 뒤 여덟 자리가 날짜인 글과 영문자가 섞인 식별자는 둔다. */
const SHORT_HEAD = String.raw`0(?:(?:${AREA}|1[16789])(?=\D{0,5}[2-9])|${SERVICE}(?=\D{0,5}[1-9]))`;
const DATE = String.raw`${YEAR}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])(?!\d)`;
const GLUED = String.raw`${NOT_AFTER_DATE}(?<!(?<![a-z\d])[a-f\d]{0,8}[a-f])${SHORT_HEAD}`
  + String.raw`(?:\d{3,4}(?:${DASH}|${GAPS}(?!${YEAR}(?!\d)))?|(?:${DASH}|${GAPS})(?!${DATE})\d{3,4})\d{4}(?![a-f])`;
/** 빗금으로 나눈 번호. 경로의 한 토막이거나 `02/2026` 처럼 월과 연도로 읽히면 둔다. */
const SLASH = String.raw`${MAYBE_GAPS}\/${MAYBE_GAPS}`;
const SLASHED = String.raw`(?<![/\\])(?!02${SLASH}${YEAR}(?!${SLASH})${BREAK}?${YEAR_OR_TIME}(?!\d))`
  + String.raw`(?:(?:(?:${COUNTRY}|0)(?:1[016789]|${AREA}(?=\D{0,5}[2-9])|${SERVICE})|070)(?:${SLASH}\d{3,4}(?:${SLASH}|${BREAK})?|${BREAK}?\d{3,4}${SLASH})`
  + String.raw`|(?:\+|00)82${SLASH}0?(?:1[016789]|${AREA}|${SERVICE})(?:${SLASH}|${BREAK})?\d{3,4}(?:${SLASH}|${BREAK})?)\d{4}(?!\d|[/\\]\w|\.[a-z0-9]{1,5}\b)`;
/** 숫자가 섞인 식별자. 안쪽의 숫자를 보지 않고 통째로 지나간다. */
const IDENTIFIER = String.raw`(?<![A-Za-z0-9])(?:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|(?=[0-9]*[a-f])[0-9a-f]{16,})(?![A-Za-z0-9])`;
const numberPattern = (numbers: string): RegExp =>
  // eslint-disable-next-line security/detect-non-literal-regexp -- 이 파일의 고정 상수 조각만 잇는다
  new RegExp(`(?<id>${IDENTIFIER})|${NOT_AFTER_JOB_ID}${NOT_AFTER_KOREAN_JOB_ID}${NUMBER_START}(?:${numbers})(?!\\d)`, 'gi');
const SEPARATED_NUMBER = numberPattern(`${PERSONAL}|${OLD_PERSONAL}|(?<resident>${RESIDENT})|${REGIONAL}`);
/** 나눈 모양이 뚜렷한 번호를 먼저 찾고 남은 글에서만 찾는다. */
const LOOSE_NUMBER = numberPattern(`${GLUED}|${SLASHED}`);

const FULL_WIDTH = /[\uff08\uff09\uff0b\uff0e-\uff19\uff3f]/g;
/** 전각으로 적은 숫자와 기호를 반각으로 바꾼 글. 길이가 같아 찾은 자리를 원래 글에 그대로 쓴다. */
const halfWidth = (text: string): string =>
  text.replace(FULL_WIDTH, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0)).replace(/\u3000/g, ' ');

/** 웹 주소 안의 자리인지. 앞의 200자까지만 본다. */
const isInUrl = (text: string, at: number): boolean => /\bhttps?:\/\/[^\s"'<>(),|]*$/i.test(text.slice(Math.max(0, at - 200), at));

const replaceNumbers: ReplaceNumbers = (text, change) =>
  [SEPARATED_NUMBER, LOOSE_NUMBER].reduce((current, numbers) => {
    const plain = halfWidth(current);
    let result = '';
    let end = 0;
    for (const { 0: { length }, index, groups } of plain.matchAll(numbers)) {
      if (groups?.id !== undefined || (numbers === LOOSE_NUMBER && isInUrl(plain, index))) continue;
      result += current.slice(end, index) + change(current.slice(index, index + length), groups?.resident === undefined ? 'PHONE' : 'CREDENTIAL');
      end = index + length;
    }
    return result + current.slice(end);
  }, text);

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
