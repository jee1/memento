/**
 * 구분 기호로 이어 적은 글에서 다음 이름이 시작하는 자리.
 * 그 앞에서 줄을 나누면 규칙마다 값의 끝을 따로 정하지 않아도 이름과 값을 하나씩 적은 글처럼 읽는다.
 */
import type { MaskedRange } from './assigned-ranges.js';

/** 영문으로 시작하는 이름. 앞의 값과 붙어 있으면 여기서 값이 끝난다. */
export const ENGLISH_KEY_NAME = String.raw`(?:API|Secret)\s?키`;
/** 비밀 값에 붙이는 한글 이름. 문장, 칸, 다음 이름을 찾는 규칙이 이 목록을 함께 쓴다. 긴 이름을 먼저 적는다. */
export const KOREAN_SECRET_NAME =
  String.raw`비밀\s?번호|비번|패스워드|암호\s?키|암호|토큰\s?값|토큰|시크릿\s?키|시크릿|(?:인증|접속|비밀|액세스|보안|서비스)\s?키|${ENGLISH_KEY_NAME}`;
const KOREAN_NAME = String.raw`(?!(?:암호|토큰)화)(?:${KOREAN_SECRET_NAME})|주민(?:등록)?\s?번호`;
const FLAG = String.raw`--(?:[a-z0-9]{1,20}-){0,3}(?:password|passwd|token|secret(?:-(?:access-)?key)?|access-key|api-?key)\s`;
const FIELD_NAME = '(?:password|passwd|passphrase|pwd|pw|token|secret|api[_-]?key|credentials?|authorization)';
const FIELD = String.raw`${FIELD_NAME}["']?\s{0,3}[:=]`;
const DASH = String.raw`[\u2010-\u2015\u2212\uFF0D]`;
// eslint-disable-next-line security/detect-non-literal-regexp -- 이 파일의 고정 상수 조각만 잇는다
const NEXT_NAME = new RegExp([
  KOREAN_NAME,
  String.raw`(?<!\w)pass(?:word|code|phrase)\s{1,3}is\b`,
  String.raw`(?<!\w)(?:\w{1,40}_)?pass["']?\s{0,3}[:=]\s`,
  String.raw`(?<!\w)bearer\s|(?<!\w)curl\s`,
  FLAG,
  // 영문 칸 이름은 값 뒤에 구분 기호로 이어 적은 것만 본다.
  String.raw`(?<=[^\s:=(\[{"'\x60,;/|)\]}][,;/|)\]}]{1,3})${FIELD}`,
  // 긴 줄표로 나눈 번호. 값의 글자로 이어 읽지 않게 한다.
  String.raw`(?<![\d-])0\d{1,2}${DASH}\d{3,4}${DASH}\d{4}(?!\d)`,
].join('|'), 'gi');

// eslint-disable-next-line security/detect-non-literal-regexp -- 이 파일의 고정 상수 조각만 잇는다
const NAME_OR_MARKER = new RegExp(String.raw`\[REDACTED:|${KOREAN_NAME}|${FIELD}`, 'i');
/** 값 하나로 가린 자리에 다른 이름이나 앞서 적은 표식이 들었는지 */
export const holdsAnotherValue = (value: string): boolean => NAME_OR_MARKER.test(value);

/** 이름 바로 앞의 구분 기호. 여는 따옴표와 괄호는 뒤의 이름에, 닫는 괄호는 앞의 값에 붙는다. */
const SEPARATORS = /(?:(?:<br\s?\/?>|[,;/|([{.&+*]){1,6}(?:\\{0,4}["'`])?|(?<=["'`\s:=]\\{0,4})["'`])$/i;
/** 앞의 이름이 기다리는 값의 자리. 따옴표 없이 적은 값에는 따옴표 하나가 붙기도 한다. */
const AWAITED = String.raw`(?:(?:${KOREAN_NAME})[가-힣]{0,3}|(?:${FIELD_NAME}|api\skey)(?:\s{1,3}is)?)(?:(?:\\{0,4}["'])?\s{0,3}[:=]?\s{0,3}(?:bearer\s{1,3})?(?:\\{0,4}["'])?[^\s"'가-힣]{0,40}|(?:key)?\s{0,3}[:=]\s{0,3}(?:bearer\s{1,3})?[^\s"'가-힣\\]{1,40}\\{0,4}["'][^\s"'가-힣]{0,20})`;
/** 영문 칸 이름(`pw`, `db_password`, `secretKey`) 바로 뒤에서 이스케이프한 따옴표를 연 자리. 앞말이 값의 자리에 오면 뺀다. */
// eslint-disable-next-line security/detect-non-literal-regexp -- 이 파일의 고정 상수 조각만 잇는다
const ESCAPED_OPENING = new RegExp(String.raw`(?<!\w|${AWAITED})\w{0,40}(?:${FIELD_NAME}(?:[_-]?key)?|bearer|api\skey|secret\w{0,40}|(?:access|private|encryption|signing|master)[_-]?key)\d{0,3}(?:\\{0,4}["'])?\s{0,3}[:=]\s{0,3}\\{1,4}$`, 'i');
/** 이름 뒤에서 이스케이프한 따옴표를 닫는 자리. 다른 칸이 새로 여는 따옴표는 뺀다. */
// eslint-disable-next-line security/detect-non-literal-regexp -- 이 파일의 고정 상수 조각만 잇는다
const ESCAPED_CLOSING = new RegExp(String.raw`[^"'\n]{0,128}(?<!\\|${FIELD_NAME}\s{0,3}[:=]\s{0,3})\\{1,4}["']`, 'iy');
/** 구분 기호를 찾아 되돌아보는 길이 */
const LOOK_BACK = 64;
const BREAK = '\n';

export interface SplitText {
  text: string;
  /** 가린 자리를 나누기 전의 자리로 옮긴다. 새로 적는 따옴표는 뺀다. ranges 는 앞에서부터 차례로 놓인다. */
  toOriginal(ranges: MaskedRange[]): MaskedRange[];
}

/** 다음 이름 앞에서 줄을 나눈 글. 나눌 자리가 없으면 undefined. */
export function splitBeforeNames(text: string): SplitText | undefined {
  const breaks: number[] = [];
  let [split, done] = ['', 0];
  for (const { 0: name, index } of text.matchAll(NEXT_NAME)) {
    const before = text.slice(Math.max(done, index - LOOK_BACK), index);
    const at = opensValue(before, text, index + name.length) ? undefined : breakBefore(before, index);
    if (at === undefined) continue;
    split += text.slice(done, at);
    breaks.push(split.length);
    split += BREAK;
    done = at;
  }
  if (breaks.length === 0) return undefined;
  return { text: split + text.slice(done), toOriginal: (ranges) => withoutBreaks(text, ranges, breaks) };
}

/** 칸의 값으로 이름만 적은 따옴표인지: `pw=\"비밀번호\"` */
function opensValue(before: string, text: string, nameEnd: number): boolean {
  if (!/["']$/.test(before) || !ESCAPED_OPENING.test(before.slice(0, -1))) return false;
  ESCAPED_CLOSING.lastIndex = nameEnd;
  return ESCAPED_CLOSING.test(text);
}

/** 이름 앞의 글이 값으로 끝날 때 줄을 나눌 자리. 앞에 값이 없으면 undefined. */
function breakBefore(before: string, nameStart: number): number | undefined {
  const separators = SEPARATORS.exec(before)?.[0] ?? '';
  const value = before.slice(0, before.length - separators.length);
  // `"이름": "비밀번호` 처럼 `:` 나 `=` 뒤에서 따옴표만 열면 아직 값이 오지 않았다.
  if (value === '' || (separators !== '' && (/^["'`]$/.test(separators) ? /[\s:=]$/ : /\s$/).test(value))) return undefined;
  // 구분 기호가 없으면 `새비밀번호` 처럼 이어진 낱말이거나 띄어 적은 이름일 때가 많아 영문자나 기호 뒤만 본다.
  return separators === '' && !/[!-~]$/.test(value) ? undefined : nameStart - separators.length;
}

/** 나누기 전의 자리. 나눈 자리에서 끝난 값이 뒤 따옴표를 이스케이프한 `\\` 로 끝나면 `\\` 는 남긴다. */
function withoutBreaks(text: string, ranges: MaskedRange[], breaks: number[]): MaskedRange[] {
  let passed = 0;
  const original = (position: number): number => {
    while (passed < breaks.length && breaks[passed]! < position) passed += 1;
    return position - passed;
  };
  return ranges.map((range) => {
    const start = original(range.start);
    let end = original(range.end);
    if (range.end === breaks[passed] && /["']/.test(text.charAt(end))) while (end > start + 1 && text[end - 1] === '\\') end -= 1;
    return { ...range, close: '', start, end };
  });
}
