/**
 * 문장에 적은 비밀 값. `비밀번호는 값` 이나 `password is 값` 처럼 이름과 값을 말로 이어 적은 글을 읽는다.
 * 그대로 두는 형태는 `text-redaction-exemptions.ts` 에 더한다.
 */
import { applyRanges } from './assigned-ranges.js';
import { maskedRanges } from './masked-ranges.js';
import { ENGLISH_KEY_NAME, KOREAN_SECRET_NAME, splitBeforeNames } from './next-names.js';
import { JOINER } from './number-patterns.js';
import {
  FILE_OR_NAME, hasMixedCharacters, isNamedHolder, isReference, PASSWORD_PROPERTY, PLAIN_URL, PLAIN_WORD, RELATIVE_PATH, ROOTED_PATH,
} from './text-redaction-exemptions.js';
import type { Mark } from './text-redaction.js';
import type { RedactionRule } from './types.js';

function pattern(source: string, flags: string): RegExp {
  // eslint-disable-next-line security/detect-non-literal-regexp -- 이 파일의 고정 상수 조각만 잇는다
  return new RegExp(source, flags);
}

/** 값의 글자. 따옴표와 한글은 들지 않는다. */
const KOREAN_VALUE_CHARACTER = `[!#-&(-_a-~${JOINER}]`;
/** 한글 이름과 구분 */
const KOREAN_NAME =
  `(${KOREAN_SECRET_NAME})`
  + String.raw`(\s?(?:는|은|가|이|를|을)\s{0,3}|\s{0,3}[:=]\s{0,3}|\s{1,3})`;
const KOREAN_SECRET = pattern(
  KOREAN_NAME
  + '(["\'`「『*(]{0,3})'
  + `(${KOREAN_VALUE_CHARACTER}{4,128})`
  + '(?=["\'`」』*).,!?]{0,3}(?:\\s{0,3}'
  + '(?:(입니다|이에요|예요|이야(?!기)|이다|임(?![가-힣])|이고|이며|이었|였|인데|이니까|에요|(?:야|고)(?![가-힣]))'
  + '|((?:으로|로)(?![가-힣])|라고|이라)'
  + '|(?<=[!-~])((?:를|을|이|가|은|는|도|만|와|과|랑|이랑|하고|(?:으)?로(?:만|도|는)|니까|요|거든|거든요|네|네요|다)(?![가-힣]))'
  + '|(?=\\n|$))|[,.;]\\s|(\\s)))',
  'gi',
);
const KOREAN_PASSWORD_LABEL = /^(?:비밀\s?번호|비번|패스워드|암호)$/;
const ENGLISH_PASSWORD =
  /((?:\b|(?<=\\[nrt]))pass(?:word|code|phrase)\s{1,3}is(?:\s?:)?\s{1,3})(["'`]?)((?:(?!["'`])[!-~\uFDD0-\uFDEF]){6,128})(?=["'`]?(?:[.,;!)]{0,2}(?:\s*$|\s*\n)|[.,;!]\s|(\s)))/gim;
/** 값을 여는 기호. 이스케이프한 따옴표와 글로 적은 줄바꿈도 읽는다. */
const VALUE_OPENERS = '((?:\\\\{1,8}[nrt]){0,4}(?:\\\\{0,8}["\']|[`「『“‘【《〈*(]){0,3})';
/** redactSentences 가 읽는 여는 기호 */
const KOREAN_OPENERS = /^["'`「『*(]*$/;
const ENGLISH_OPENERS = /^["'`]?$/;
/** 값의 글자가 끝난 자리까지 읽은 이름과 값. `API 키` 의 `API` 는 다음 이름이다. */
const wholeValue = (name: string, shortest: number): RegExp => pattern(
  String.raw`${name}${VALUE_OPENERS}((?:(?!${ENGLISH_KEY_NAME})${KOREAN_VALUE_CHARACTER}){${shortest},128})(?=${ENGLISH_KEY_NAME}|(?!${KOREAN_VALUE_CHARACTER}))`, 'gi',
);
const KOREAN_WHOLE_VALUE = wholeValue(KOREAN_NAME, 4);
const ENGLISH_WHOLE_VALUE = wholeValue(String.raw`((?:\b|(?<=\\[nrt]))pass(?:word|code|phrase)\s{1,3}is)((?:\s?:)?\s{1,3})`, 6);
/** 값 끝에 남은 닫는 기호, 문장 부호, 글자로 적은 줄바꿈 */
const VALUE_CLOSERS = /(?:[)\]}>:;,.|*\\]|(?<=\\)[nrt])+$/;
/** 채워 넣을 자리(1, 2: 안에 적은 이름)와 뒤에 붙은 기호 */
const FILLED_LATER = /^(?:\{\{([^{}]*)\}\}|<([^<>\n]{1,60})>)(?:[)\]}>:;,.|*\\]|(?<=\\)[nrt])*$/;
/** 값 뒤에 이어 적은 줄바꿈과 탭 */
const NEXT_LINE = /\\{1,8}[nrt]/;
/** 값 뒤에 이어 적은 태그 */
const NEXT_TAG = /<\/?[a-z][a-z0-9-]{0,20}(?:\s|\/?>)/i;
/** 이미 가린 값. 글로 적은 줄바꿈이 이어진 값은 뺀다. */
const MASKED_VALUE = /^(?:\\{1,8}[nrt])*\[REDACTED:[A-Z_]{1,60}(?:#\d{1,9})?\](?![.,;)*]{0,3}\\{1,8}[nrt])/;
/** 번호를 붙인 표식이나 글로 적은 줄바꿈 뒤의 표식뿐인 값. 뒤 따옴표를 이스케이프한 글자도 읽는다. */
const ONLY_MARK = /^(?:(?:\\{1,8}[nrt])*\[REDACTED:[A-Z_]{1,60}#\d{1,9}\]|(?:\\{1,8}[nrt])+\[REDACTED:[A-Z_]{1,60}\])[.,;)*]{0,3}\\{0,64}$/;
/** 이미 가린 표식(1: 번호)과 글로 적은 줄바꿈. */
const MARKED_LINE = /^(?:\\{1,8}[nrt])*\[REDACTED:[A-Z_]{1,60}(#\d{1,9})?\][.,;)*]{0,3}(?:\\{1,8}[nrt])+/;
/** 이미 가린 값 뒤에 다른 칸이나 태그가 이어지는 자리 */
const MASKED_FIELD = /^\[REDACTED:[A-Z_]{1,60}(?:#\d{1,9})?\][,;:|&/<]/;
/** 값과 뒤에 붙여 적은 주소나 파일 이름을 나누는 자리 */
const FIRST_PART = /^(?:(?!\[REDACTED:)[^)\]}>,;|<:]){8,}(?=[)\]}>,;|<:])/;
/** 비밀번호의 조건을 적은 정규식 */
const CHARACTER_CLASS = /\[[^[\]]{0,40}(?:a-z|0-9|\\[dws])[^[\]]{0,40}\]/i;
/** 닫는 기호 뒤에 다른 글이 이어지는 자리 */
const RUNS_ON = /^((?:["'`」』”’】》〉)\]}>:;,.|*\\]|(?<=\\)[nrt]){0,8}\s{0,3})[가-힣\w]/;
/** 닫는 기호 가운데 문장이나 따옴표 글이 끝난 자리 */
const ENDED = /[.,;]\s|["'`][)\]},:;|]/;
/** 닫는 기호 뒤에서 글로 적은 줄이 끝난 자리 */
const LINE_ENDS = /^(?:\\{0,8}["'`」』”’】》〉)\]}>:;,.|*]){0,8}\s{0,3}\\{1,8}[nrt]/;
/** 닫는 기호 뒤에서 줄이 끝난 자리 */
const REAL_LINE_ENDS = /^["'`」』”’】》〉)\]}>:;,.|*\\]{0,16}[^\S\n]*(?:$|\n)/;
/** 설명에 적은 이름과 값을 나누는 모양 */
const STRONGLY_MIXED = /^(?=.*[a-z])(?=.*\d)(?=.*[A-Z!@#$^&~])/;
/** 파일 이름 뒤에 적은 줄 번호 */
const LINE_NUMBER = /(?:(?::\d{1,6}){1,2}|#L\d{1,6}(?:-L?\d{1,6})?)$/;
/** 함수 호출이나 글자의 범위 */
const CALL_OR_RANGE = /\w\($|(?<![a-z\d])(?:a-z|0-9)/i;
/** 닫는 기호 뒤에서 값이라고 밝힌 서술어 */
const STATED_AFTER = /^\\{0,8}["'`」』”’】》〉)\]}*]{0,4}(?:입니다|이에요|예요|이다(?![가-힣])|이고(?![가-힣])|이며)/;
/** 이름에 쓰지 않는 기호. 연산자와 버전 표기는 뺀다. */
const NOT_IN_NAMES = /(?<!^|[@:])[!^~](?![=.])/;
const ALGORITHM_PART = '(?:[-_/](?:sha\\d{0,3}|gcm|cbc|ctr|ecb|oaep|pss|poly1305)){0,4}';
/** 키 대신 적은 알고리즘의 이름. 크기는 네 자리까지 한 번 적는다: `aes-256-gcm` */
export const ALGORITHM = pattern(
  String.raw`^(?:sha|hmac|aes|rsa|md|argon2?|pbkdf|bcrypt|scrypt|chacha|ed|hs|rs|es|ps)[\da-z]{0,3}${ALGORITHM_PART}(?:[-_/]\d{1,4})?${ALGORITHM_PART}$`, 'i');
/** 가린 자리와 이어 적은 다음 이름 */
export const NAME_IN_VALUE = /pass|pwd|token|secret|key|credential|authorization/i;
export const MARKS = /\[REDACTED:[A-Z_]{1,60}(?:#\d{1,9})?\]/g;

export function koreanRule(label: string): RedactionRule {
  if (KOREAN_PASSWORD_LABEL.test(label)) return 'PASSWORD';
  return label.startsWith('토큰') ? 'TOKEN' : 'CREDENTIAL';
}

/** 문장 속 값 자리에 온 참조, 경로, 이름, 낱말인지. stated 는 `:` 나 서술어로 값이라고 밝힌 글이다. */
export function isPlainInSentence(value: string, stated: boolean): boolean {
  return isReference(value) || isNamedHolder(value) || PLAIN_WORD.test(value) || PLAIN_URL.test(value) || FILE_OR_NAME.test(value)
    || ROOTED_PATH.test(value) || (RELATIVE_PATH.test(value) && !(stated && /\d/.test(value)));
}

/** 값을 가리고, 뒤 따옴표를 이스케이프한 `\\` 는 남긴다. */
function maskBeforeEscape(value: string, rule: RedactionRule, mark: Mark, next: string): string {
  const escape = /^["']/.test(next) ? /(?<=[^\\])\\+$/.exec(value)?.[0] ?? '' : '';
  return mark({ rule, value: value.slice(0, value.length - escape.length) }) + escape;
}

/** 이름과 이어 적은 값을 함께 읽는 길이 */
const AFTER_NAME = 16;
/** 값의 글자로 이어 적은 `password is 값` 이나 `API 키: 값` 의 이름 앞까지 잰 길이. 이름은 남겨야 그 뒤의 값도 읽는다. */
function lengthBeforeName(value: string, next: string): number {
  const name = /^\s{1,3}is(?:["'\\]*\s{0,3}[:=]|\s{1,3}(?=\S{0,6}[\d!@#$%^&*])\S)/i.test(next) ? /(?<=\W|\\[nrt])pass(?:word|code|phrase)$/i.exec(value)
    : /^\s?키["'\\]*(?:\s{0,3}[:=]|(?:는|은)?\s{1,3}["'`]?[A-Za-z0-9])/.test(next) ? /(?<=.)(?:API|Secret)$/i.exec(value) : null;
  return name?.index ?? value.length;
}

/** 찾은 값을 바꾸고, 값에 이어 적은 이름이 있으면 그 이름부터 다시 읽는다. */
function replaceValues(text: string, values: RegExp, replacer: (match: string, ...groups: never[]) => string): string {
  const parts: string[] = [];
  let read = 0;
  values.lastIndex = 0;
  for (let found = values.exec(text); found; found = values.exec(text)) {
    const [match] = found;
    const end = found.index + match.length;
    const replaced = replacer(match, ...[...found.slice(1), found.index, text] as never[]);
    const nameLength = match.length - lengthBeforeName(match, text.slice(end, end + AFTER_NAME));
    parts.push(text.slice(read, found.index), replaced.slice(0, replaced.length - nameLength));
    read = end - nameLength;
    values.lastIndex = read;
  }
  return parts.length === 0 ? text : parts.join('') + text.slice(read);
}

/** 이름 뒤에 문장으로 이어 적은 값을 가린다. */
export function redactSentences(text: string, mark: Mark): string {
  const korean = replaceValues(text, KOREAN_SECRET, (
    match: string, label: string, separator: string, wrapper: string, value: string,
    copula: string | undefined, direction: string | undefined, particle: string | undefined, open: string | undefined, offset: number, whole: string,
  ) => {
    const isPassword = KOREAN_PASSWORD_LABEL.test(label);
    const trailing = /[.,;)*]+$/.exec(value)?.[0] ?? '';
    const secret = trailing.length < value.length ? value.slice(0, value.length - trailing.length) : value;
    const stated = /[:=]/.test(separator) || (copula !== undefined && direction === undefined);
    // 뒤에 다른 말이 이어지면 `비밀번호: 값 (임시)` 처럼 이름 뒤에 `:` 나 `=` 가 있을 때만 값으로 본다.
    const runsOn = open !== undefined && !/[.,;]$/.test(value);
    if (runsOn && !/[:=]/.test(separator)) return match;
    if ((runsOn || particle !== undefined)
      && (secret.length < 8 || !hasMixedCharacters(secret) || PASSWORD_PROPERTY.test(secret))) {
      return match;
    }
    if (isPlainInSentence(secret, stated) || (/^암호\s?키$/.test(label) && ALGORITHM.test(secret)) || isMarkedLine(value) || ONLY_MARK.test(secret)) return match;
    if (isPassword ? !stated && !hasMixedCharacters(secret) : secret.length < 8 || !hasMixedCharacters(secret)) {
      return match;
    }
    const next = whole.slice(offset + match.length, offset + match.length + AFTER_NAME);
    const length = lengthBeforeName(secret, next);
    const masked = maskBeforeEscape(secret.slice(0, length), koreanRule(label), mark, next.charAt(0));
    return `${label}${separator}${wrapper}${masked}${secret.slice(length)}${secret === value ? '' : trailing}`;
  });
  return replaceValues(korean, ENGLISH_PASSWORD, (match: string, prefix: string, quote: string, value: string, open: string | undefined, offset: number, whole: string) => {
    if (!hasMixedCharacters(value) || PLAIN_WORD.test(value) || ONLY_MARK.test(value.replace(/[.,;)]+$/, ''))) return match;
    const runsOn = open !== undefined && !/[.,;!]$/.test(value);
    if (runsOn && (value.length < 8 || !/\d/.test(value) || PASSWORD_PROPERTY.test(value))) return match;
    const next = whole.slice(offset + match.length, offset + match.length + AFTER_NAME);
    const length = Math.min(lengthBeforeName(value, next), value.length - (/[.,;)]+$/.exec(value)?.[0].length ?? 0));
    return `${prefix}${quote}${maskBeforeEscape(value.slice(0, length), 'PASSWORD', mark, next.charAt(0))}${value.slice(length)}`;
  });
}

/**
 * 문장 속 값에서 값의 글자가 끝난 자리를 값의 끝으로 읽어 가린다.
 * 줄 끝에 온 값과 같은 기준으로 본다.
 * 다른 규칙이 모두 끝난 글에 쓰므로 앞선 규칙의 결과를 바꾸지 않는다.
 */
export function redactWholeValues(text: string, mark: Mark): string {
  const maskValue = (
    match: string, name: string, separator: string, opener: string, value: string, offset: number, whole: string,
  ): string => {
    const end = offset + match.length;
    const isEnglish = /^pass/i.test(name);
    const rule = isEnglish ? 'PASSWORD' : koreanRule(name);
    const found = maskedLength(value, whole.slice(end, end + 12), {
      stated: !isEnglish && /[:=]/.test(separator),
      isPassword: rule === 'PASSWORD',
      isRead: (isEnglish ? ENGLISH_OPENERS : KOREAN_OPENERS).test(opener),
      isSpoken: !isEnglish && !/[:=]/.test(separator),
    });
    if (found === undefined) return match;
    const length = Math.min(found, lengthBeforeName(value, whole.slice(end, end + AFTER_NAME)));
    return `${name}${separator}${opener}${mark({ rule, value: value.slice(0, length) })}${value.slice(length)}`;
  };
  const masked = replaceValues(replaceValues(text, KOREAN_WHOLE_VALUE, maskValue), ENGLISH_WHOLE_VALUE, maskValue);
  // 가린 자리 옆의 글을 문장 규칙이 새로 값으로 읽기도 한다. 다시 가려도 결과가 같게 여기서 함께 가린다.
  if (masked === text) return text;
  const again = redactSentences(masked, (found) => MASKED_VALUE.test(found.value) ? found.value : mark(found));
  // 이 글을 다시 받을 때처럼 다음 이름 앞에서도 나눠 읽는다.
  const split = splitBeforeNames(again);
  const parted = split && maskedRanges(split.text, (one, unique) => redactSentences(one, (found) => MASKED_VALUE.test(found.value) ? found.value : unique(found)));
  return parted ? applyRanges(again, split.toOriginal(parted), mark) : again;
}

interface ValueContext {
  stated: boolean;
  isPassword: boolean;
  /** 여는 기호가 redactSentences 도 읽는 모양인지 */
  isRead: boolean;
  /** 한글 이름 뒤에 `:` 없이 말로 이어 적었는지 */
  isSpoken: boolean;
}

/** 값의 글자로 이어진 글에서 앞에서부터 가릴 길이. 값이 아니면 undefined. next 는 그 뒤의 글이다. */
function maskedLength(found: string, next: string, { stated, isPassword, isRead, isSpoken }: ValueContext): number | undefined {
  const written = firstLine(found, next);
  if (written.length < 4) return undefined;
  const after = found.slice(written.length) + next;
  // `이름(32자` 의 괄호는 설명을 여는 괄호다.
  const value = /^[가-힣]/.test(after) ? written.replace(/[([]\d{0,3}$/, '') : written;
  const closers = VALUE_CLOSERS.exec(value)?.[0] ?? '';
  const bare = value.slice(0, value.length - closers.length);
  // 닫는 기호 없이 빈칸과 말이 이어지는 값은 redactSentences 와 같은 기준으로 본다.
  if (closers === '' && /^[^\S\n]+(?!\\{1,8}[nrt])\S/.test(after) && (isRead || isSpoken)) return undefined;
  const filledLater = FILLED_LATER.exec(value);
  if (filledLater && isFillName(filledLater[1] ?? filledLater[2] ?? '')) return undefined;
  if (/^\$[{(]/.test(value) || CHARACTER_CLASS.test(value) || MASKED_FIELD.test(value)) return undefined;
  // `:` 없이 뒤에 글이 이어지면 설명에 적은 이름일 때가 많아 나눠 본다.
  const isDescription = isSpoken && !endsHere(closers + after);
  if ([value, bare].some((one) => isPlainInSentence(one, stated))) return firstPartLength(value, stated, isDescription);
  // 앞선 규칙이 가린 자리는 그대로 두고, 그 옆의 글이 비밀번호다울 때 함께 가린다.
  const hasMark = value.search(MARKS) >= 0;
  const unmarked = value.replace(MARKS, '').replace(VALUE_CLOSERS, '');
  if (hasMark && NAME_IN_VALUE.test(unmarked)) return undefined;
  if (isDescription && isDescribed(unmarked)) return undefined;
  const runsOn = LINE_ENDS.test(closers + after) ? undefined : RUNS_ON.exec(closers + after)?.[1];
  const needsPassword = !isPassword || (runsOn !== undefined && !ENDED.test(runsOn)) || hasMark;
  if (needsPassword ? !isPasswordLike(unmarked) : !stated && !hasMixedCharacters(bare)) return undefined;
  return trimmedLength(value);
}

/** 채워 넣을 자리의 이름인지. 숫자는 비밀을 가리키는 이름 끝에만 온다: `API_KEY_2`, `db_password_v2` */
function isFillName(name: string): boolean {
  if (!/\d/.test(name)) return !isPasswordLike(name);
  return (NAME_IN_VALUE.test(name) || /_pw_/i.test(name)) && /^(?:(?:[A-Z]+_)+V?|(?:[a-z]+_)+v?)\d{1,2}$/.test(name);
}

/** 번호로 배열의 원소를 가리키는 참조: `tokens[0].value` */
const INDEXED = /^[A-Za-z_$.]{1,40}\[\d{1,4}\](?:[.[]|$)/;

/** 주소나 파일 이름을 붙여 적은 글에서 그 앞의 값만 가릴 길이 */
function firstPartLength(value: string, stated: boolean, isDescription: boolean): number | undefined {
  const first = FIRST_PART.exec(value)?.[0] ?? '';
  if (INDEXED.test(value) || !isPasswordLike(first) || isPlainInSentence(first, stated) || (isDescription && isDescribed(first))) return undefined;
  return FILLED_LATER.test(value) ? trimmedLength(value) : first.length;
}

/** 글로 적은 다음 줄과 태그 앞까지의 글. 태그는 네 글자 뒤부터 본다. */
function firstLine(found: string, next: string): string {
  const lineEnd = found.search(NEXT_LINE);
  const line = lineEnd < 0 ? found : found.slice(0, lineEnd);
  const tag = (line.slice(4) + (lineEnd < 0 ? next : '')).search(NEXT_TAG);
  return tag < 0 ? line : line.slice(0, tag + 4);
}

/** 값이 아니라 설명에 적은 이름, 경로, 날짜인지 */
export const isDescribed = (value: string): boolean =>
  !STRONGLY_MIXED.test(value) || (NAME_IN_VALUE.test(value) && !NOT_IN_NAMES.test(value)) || CALL_OR_RANGE.test(value) || isPlainInSentence(value.replace(LINE_NUMBER, ''), false);

/** 값 뒤에서 줄이나 문장, 따옴표 글이 끝나거나 서술어가 오는지 */
function endsHere(rest: string): boolean {
  return LINE_ENDS.test(rest) || REAL_LINE_ENDS.test(rest) || STATED_AFTER.test(rest) || ENDED.test(RUNS_ON.exec(rest)?.[1] ?? '');
}

/** 줄 끝에 온 값처럼 `}` 와 `:` 는 값에 넣고, 문장 부호와 뒤 글자를 이스케이프한 `\\` 는 남긴다. 네 글자가 안 되면 값이 아니다. */
function trimmedLength(value: string): number | undefined {
  const length = value.length - (/(?:[.,;)*\\]|(?<=\\)[nrt])+$/.exec(value)?.[0].length ?? 0);
  return length < 4 ? undefined : length;
}

/** 이미 가린 표식과 다음 줄의 글인지. 다음 줄의 글이 번호 없는 표식에 이어지거나 값이 될 만하면 함께 가린다. */
function isMarkedLine(value: string): boolean {
  const mark = MARKED_LINE.exec(value);
  if (!mark) return false;
  const nextLine = value.slice(mark[0].length);
  const rest = nextLine.replace(VALUE_CLOSERS, '');
  return rest === '' || (mark[1] !== undefined && (rest.length < 4 || (!/\d/.test(nextLine) && !hasMixedCharacters(nextLine))));
}

export const isPasswordLike = (value: string): boolean => value.length >= 8 && hasMixedCharacters(value) && !PASSWORD_PROPERTY.test(value);
