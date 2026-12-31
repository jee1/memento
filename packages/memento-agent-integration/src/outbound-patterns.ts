/**
 * 보내는 글에만 쓰는 규칙. 저장할 때 쓰는 규칙(text-redaction.ts)에 번호의 모양을 더한다.
 *
 * 저장된 글은 바뀌지 않으므로, 앞뒤에 글자나 기호가 붙은 모양까지 넓게 본다.
 */
import { JOINER, NOT_AFTER_JOB_ID, numberEnds, type ReplaceNumbers } from './number-patterns.js';
import { mapEntries, plainMark, redactValue, redactWith, type Mark } from './text-redaction.js';
import type { RedactionRule } from './types.js';

const HYPHEN = String.raw`\-\u2010-\u2015\u2212\uff0d`;
const GAP = String.raw`[ \t\u00a0${JOINER}]`;
const NOT_AFTER_KOREAN_JOB_ID = String.raw`(?<!(?:주문|작업|접수|송장|실행|빌드)\s?번호(?:는|은)?[\s:#=]{0,3})`;
/** 하이픈으로 나눈 번호. `1.010-2468-1357` 처럼 목록 번호에 붙어도 소수가 아니다. */
const HYPHENATED = String.raw`(?:0\d{1,2}[${HYPHEN}]\d{3,4}|\d{6})[${HYPHEN}]\d{4}`;
/** 숫자의 가운데, 소수점과 `0x` 뒤에서는 시작하지 않는다. */
const NUMBER_START = String.raw`(?<!\d)(?:(?<!\d\.)|(?<=(?<![\w.])\d{1,2}\.)(?=${HYPHENATED}))(?<!\b0x)`;
const OLD_PERSONAL = String.raw`01[16789][${HYPHEN}]\d{7}`;
/** 지역번호와 050x, 080. 나라 번호 뒤의 070 은 다른 규칙이 끝난 뒤에 함께 본다. */
const AREA = '(?:2|[3-6][1-5])';
const SERVICE = String.raw`(?:50\d|80)`;
const SERVICE_ABROAD = String.raw`(?:50\d|[78]0)`;
/** 날짜의 일이나 줄 머리의 목록 번호에 연도나 시각 둘이 이어지면 번호가 아니다. 앞의 글로 갈리지 않으면 번호로 본다. */
const YEAR = String.raw`(?:19|20)\d\d`;
const YEAR_OR_TIME = String.raw`(?:${YEAR}|[01]\d[0-5]\d|2[0-4][0-5]\d)`;
const MONTH_NAME = 'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
const MONTH = String.raw`\b(?:${MONTH_NAME})\.?${GAP}|\d월${GAP}?|\b${YEAR}(?:\.|${GAP}){1,2}\d{1,2}(?:\.|${GAP}){1,2}`;

interface Spacing {
  /** 번호를 나누는 빈칸 */
  gap: string;
  /** 부호나 괄호 옆의 빈칸 */
  beside: string;
  /** 바로 앞이 날짜의 월인지 보는 조건 */
  afterMonth: string;
  /** 날짜에 이어진 숫자를 거르는 조건 */
  notAfterDate: string;
  /** 나라 번호 뒤에 오는 050x 와 0x0 */
  abroad: string;
}

/** 나눠 적은 번호의 모양 */
function separatedNumber({ gap, beside, afterMonth, notAfterDate, abroad }: Spacing) {
  const dash = String.raw`${beside}[${HYPHEN}]${beside}`;
  const between = String.raw`(?:${beside}[${HYPHEN}._]${beside}|\)${beside}|${gap})`;
  const country = String.raw`(?:(?:\+|00)82${between}?|82${between}|82(?=10\d{8}(?!\d)))(?:\(0\)${beside}|0)?`;
  const resident = String.raw`\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])${dash}[1-8]\d{6}`;
  const personal = String.raw`(?:${country}1[016789]|01[016789]|070|050\d)(?:${between}\d{3,4}${between}\d{4}|${between}?\d{4}${between}?\d{4})`;
  /** 지역번호 뒤의 국번은 2~9 로 시작한다. 0 이나 1 로 시작하고 뒤가 시각이나 연도면 `02 1030-1230` 같은 글이다. */
  const exchange = String.raw`(?:[2-9]\d{2,3}|[01]\d{2,3}(?!(?:${dash}|${gap})${YEAR_OR_TIME}(?!\d)))`;
  const notDayOrItem = String.raw`(?!${afterMonth}02${gap}${YEAR_OR_TIME}(?:${dash}|${gap})${YEAR_OR_TIME}(?!\d)`
    + String.raw`|(?<=(?:^|\n)[ \t]{0,8})02\)${gap}${YEAR}${gap}${YEAR}(?!\d))`;
  /** `82.` 뒤에 숫자가 여섯 자리 이상 이어지면 소수다. 0 으로 시작하는 번호는 날짜와 겹쳐 둘째 구분까지 있거나 괄호를 쓴 것만 본다. */
  const regional = String.raw`(?!82\.\d{6})${country}(?:${AREA}|${abroad})${between}?\d{3,4}${between}?\d{4}`
    + String.raw`|${notAfterDate}0(?:${AREA}${dash}\d{3,4}${dash}\d{4}`
    + String.raw`|${SERVICE}(?:(?:${dash}|${gap})\d{3,4}${dash}\d{4}|\)${beside}\d{3,4}(?:${dash}|${gap})?\d{4}|\.\d{3,4}\.\d{4}))`
    + String.raw`|${notAfterDate}${notDayOrItem}0${AREA}(?:(?:${dash}|${gap})${exchange}(?:${dash}|${gap})\d{4}|\)${beside}${exchange}(?:${dash}|${gap})?\d{4}|\.${exchange}\.\d{4})`;
  return { dash, between, country, source: `${personal}|${OLD_PERSONAL}|(?<resident>${resident})|${regional}` };
}
const SEPARATED = separatedNumber({ gap: GAP, beside: `${GAP}?`, afterMonth: `(?<=${MONTH})`, notAfterDate: String.raw`(?<!\d[-/:])`, abroad: SERVICE });

const DAY = String.raw`${YEAR}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])`;
const GAPS = `${GAP}{1,2}`;
/** 앞선 규칙이 남긴 표식 */
const MASKED = String.raw`\[REDACTED:[A-Z_]{1,40}(?:#\d{1,9})?\]`;
/** 날짜나 시각에 이어진 숫자는 번호로 보지 않는다. 다른 번호나 표식에 빗금으로 이어지거나 `본사1:` 뒤에 적은 숫자는 날짜나 시각이 아니다. */
const NOT_AFTER_DATE = String.raw`(?:(?<!\d[-/:])|(?<=[a-z가-힣](?<!\dt|오[전후]|새벽|아침|저녁|밤|낮)\d{1,3}:)|(?<=\d:)(?=0\d{8})`
  + String.raw`|(?<=(?:(?:\d{3}|${MASKED}\d{0,2})[${HYPHEN}.) \t\u00a0${JOINER}]{1,3}\d{4}|\d{9}|${MASKED}\d{1,8})\/)|(?<=[${HYPHEN}.) \t\u00a0${JOINER}](?!${DAY})\d{8}\/))`;
/** 표에서 옮긴 글처럼 빈칸을 넓게 두고 적은 번호 */
const WIDE = separatedNumber({ gap: GAPS, beside: `${GAP}{0,2}`, afterMonth: `(?<=(?:${MONTH})${GAP}?)`, notAfterDate: NOT_AFTER_DATE, abroad: SERVICE_ABROAD });
/** 휴대전화 앞의 두세 자리는 목록 번호다. 뒤의 번호를 따로 찾는다. 소수점처럼 붙은 점 뒤에서는 번호가 시작하지 않으므로 함께 본다. */
const NOT_ITEM = String.raw`(?!0${AREA}${WIDE.between}(?<!\d\.)(?:01[016789]|070|050\d)${WIDE.between}\d{3,4}${WIDE.between}\d{4}(?!\d))`;
const SPACED_SERVICE = String.raw`${NOT_AFTER_DATE}0${SERVICE}(?:${WIDE.dash}|${GAPS})\d{3,4}${GAPS}\d{4}`;

/** 붙여 쓰거나 한쪽만 나눈 번호. 국번의 첫 숫자로 다른 숫자와 가른다. 떼어 적은 연월일, 연월일 뒤의 시각, 영문자가 섞인 식별자는 둔다. */
const SHORT_HEAD = String.raw`0(?:(?:${AREA}|1[16789])(?=\D{0,5}[2-9])|${SERVICE}(?=\D{0,5}[1-9]))`;
/** 연월일 뒤에 붙은 시분초. 밀리초나 시간대까지 이어진다. */
const STAMP = String.raw`(?:[01]\d|2[0-3])[0-5]\d[0-5]\d(?:\d{3}(?!\d)|[-+])`;
const NOT_STAMP = String.raw`(?!(?<=(?<!\d)${DAY}(?:[t_]|${GAPS}))${STAMP})`;
/** 앞뒤에 붙은 글자까지 16진수로 읽히면 커밋 같은 식별자다. 팩스를 뜻하는 `F` 하나는 식별자가 아니다. */
const NOT_AFTER_HEX = String.raw`(?:(?<!(?<![a-z\d])[a-f\d]{0,8}[a-f])|(?<=(?<![a-z\d])(?-i:F)))`;
const NOT_BEFORE_HEX = String.raw`(?!(?!(?-i:F)(?![a-z\d]))[a-f][a-f\d]{0,64}(?![a-z\d]))`;
/** 카메라와 스캐너가 붙인 파일 이름, 요청마다 새로 만드는 식별자, `invoice #` 뒤의 숫자 */
const NOT_IN_NAME = String.raw`(?!(?<=(?<![a-z\d])(?:img|dscn?|pxl|vid|mvimg)[_-]?)\d{9,12}(?!\d)`
  + String.raw`|(?<=(?<![a-z\d])scan)\d{9,12}\.(?:jpe?g|png|tiff?|pdf)\b|(?<=(?<![a-z\d])(?:toolu|msg|req)_01[a-z\d]{1,40})\d`
  + String.raw`|(?<=\b(?:order|run|build|job|invoice|ticket)\s{0,2}#)\d{9,12}(?!\d))`;
const GLUED = String.raw`${NOT_AFTER_DATE}${NOT_AFTER_HEX}${NOT_IN_NAME}${NOT_STAMP}${SHORT_HEAD}`
  + String.raw`(?:\d{3,4}(?:${WIDE.dash}|${GAPS}(?!${YEAR}(?!\d)))?|(?:${WIDE.dash}|${GAPS})(?!${DAY}(?!\d))\d{3,4})\d{4}${NOT_BEFORE_HEX}`;

/** 빗금으로 나눈 번호. 경로의 한 토막이거나 `02/2026` 처럼 월과 연도로 읽히면 둔다. `연락처/` 처럼 앞이 낱말 하나면 경로가 아니다. */
const SLASH = String.raw`${GAP}{0,2}\/${GAP}{0,2}`;
const NOT_IN_PATH = String.raw`(?:(?<![/\\])|(?<=(?<![\w가-힣./\\~-])[가-힣]{1,10}\/))`;
const NOT_IN_DATE = String.raw`(?<!(?<!\d)${YEAR}-(?:0?[1-9]|1[0-2])-)(?!(?<=(?<!\d)(?:0?[1-9]|1[0-2])-)0\d${SLASH}\d{3,4}\D{1,3}${YEAR}-(?:0[1-9]|1[0-2])(?!\d))`;
const SLASHED = String.raw`${NOT_IN_PATH}${NOT_IN_DATE}(?!02${SLASH}${YEAR}${WIDE.between}?${YEAR_OR_TIME}(?!\d))`
  + String.raw`(?:(?:${WIDE.country}|0)(?:1[016789]|${AREA}(?=\D{0,5}[2-9])|${SERVICE_ABROAD})(?:${SLASH}\d{3,4}(?:${SLASH}|${WIDE.between})?|${WIDE.between}?\d{3,4}${SLASH})`
  + String.raw`|(?:\+|00)82${SLASH}0?(?:1[016789]|${AREA}|${SERVICE_ABROAD})(?:${SLASH}|${WIDE.between})?\d{3,4}(?:${SLASH}|${WIDE.between})?)\d{4}(?!\d|\/\w|\\(?![nrtu])\w|\.[a-z0-9]{1,5}\b)`;

/** 숫자가 섞인 식별자. 안쪽의 숫자를 보지 않고 통째로 지나간다. */
const IDENTIFIER = String.raw`(?<![A-Za-z0-9])(?:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|(?=[0-9]*[a-f])[0-9a-f]{16,})(?![A-Za-z0-9])`;
const numberPattern = (numbers: string): RegExp =>
  // eslint-disable-next-line security/detect-non-literal-regexp -- 이 파일의 고정 상수 조각만 잇는다
  new RegExp(`(?<id>${IDENTIFIER})|${NOT_AFTER_JOB_ID}${NOT_AFTER_KOREAN_JOB_ID}${NUMBER_START}(?:${numbers})(?!\\d)`, 'gi');
const SEPARATED_NUMBER = numberPattern(SEPARATED.source);
const WIDE_NUMBER = numberPattern(`${NOT_ITEM}(?:${WIDE.source})|${SPACED_SERVICE}`);
const LOOSE_NUMBER = numberPattern(`${GLUED}|${SLASHED}`);

/**
 * view 에서 찾은 자리를 text 에서 바꾼다. 두 글의 길이는 같다.
 * @param endsIn 찾은 자리를 넓힐 끝을 주는 함수를 글에서 만든다. 바꿀 자리가 있을 때만 부른다.
 */
function replaceMatches(text: string, view: string, numbers: RegExp, change: Parameters<ReplaceNumbers>[1], endsIn?: typeof numberEnds): string {
  const ranges: Array<{ start: number; end: number; rule: RedactionRule }> = [];
  let endOf: ReturnType<typeof numberEnds> | undefined;
  for (const { 0: { length }, index: start, groups } of view.matchAll(numbers)) {
    if (groups?.id !== undefined || (numbers === LOOSE_NUMBER && isInUrl(view, start))) continue;
    endOf ??= endsIn?.(view);
    const [end, last] = [endOf?.(start + length) ?? start + length, ranges.at(-1)];
    if (last && start < last.end) last.end = Math.max(last.end, end);
    else ranges.push({ start, end, rule: groups?.resident === undefined ? 'PHONE' : 'CREDENTIAL' });
  }
  let result = '';
  let done = 0;
  for (const { start, end, rule } of ranges) {
    result += text.slice(done, start) + change(text.slice(start, end), rule);
    done = end;
  }
  return result + text.slice(done);
}

const FULL_WIDTH = /[\uff08\uff09\uff0b\uff0e-\uff19\uff3f]/g;
/** 전각으로 적은 숫자와 기호를 반각으로 바꾼 글. 길이가 같다. */
const halfWidth = (text: string): string =>
  text.replace(FULL_WIDTH, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0)).replace(/\u3000/g, ' ');

/** 웹 주소 안의 자리인지. 긴 글에서도 시간이 늘지 않게 가까운 앞만 읽는다. */
const isInUrl = (text: string, at: number): boolean =>
  /\b(?:(?:https?|ftp):\/\/|www\.[a-z0-9.-]{1,60}\/)[^\s"'`<>()[\]{}\\,;*|\u3000-\u303f\uff00-\uffef가-힣]*$/i.test(text.slice(Math.max(0, at - 200), at));

const replaceNumbers: ReplaceNumbers = (text, change) => replaceMatches(text, text, SEPARATED_NUMBER, change);

/** 다른 규칙이 모두 끝난 글에서 나머지 모양의 번호를 찾는다. 앞선 규칙의 판정을 바꾸지 않는다. */
const replaceRest: ReplaceNumbers = (text, change) => {
  const written = replaceMatches(text, text, WIDE_NUMBER, change, numberEnds);
  const view = halfWidth(written);
  const separated = view === written ? written : replaceMatches(written, view, WIDE_NUMBER, change, numberEnds);
  return replaceMatches(separated, halfWidth(separated), LOOSE_NUMBER, change, numberEnds);
};

const maskNumbers = (text: string): string => {
  const change = (value: string, rule: RedactionRule): string => plainMark({ rule, value });
  return replaceRest(replaceNumbers(text, change), change);
};

/** 보낼 글 하나를 가린다. */
export function redactOutboundText(text: string): string {
  return redactOutboundWith(text, plainMark);
}

export function redactOutboundWith(text: string, mark: Mark): string {
  return replaceRest(redactWith(text, mark, replaceNumbers), (value, rule) => mark({ rule, value }));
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
