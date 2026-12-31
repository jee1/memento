/**
 * 구분 기호로 이어 적은 글에서 다음 이름이 시작하는 자리.
 * 그 앞에서 줄을 나누면 규칙마다 값의 끝을 따로 정하지 않아도 이름과 값을 하나씩 적은 글처럼 읽는다.
 */
import type { MaskedRange } from './assigned-ranges.js';

const KEY_KIND = '(?:API|인증|접속|비밀|액세스|보안)';
const KOREAN_NAME = String.raw`비밀번호|비번|패스워드|암호(?!화)|토큰(?!화)|시크릿|${KEY_KIND}\s?키|주민(?:등록)?\s?번호`;
const FLAG = String.raw`--(?:[a-z0-9]{1,20}-){0,3}(?:password|passwd|token|secret(?:-(?:access-)?key)?|access-key|api-?key)\s`;
const FIELD = String.raw`(?:password|passwd|passphrase|pwd|pw|token|secret|api[_-]?key|credentials?|authorization)["']?\s{0,3}[:=]`;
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
  for (const { index } of text.matchAll(NEXT_NAME)) {
    const at = breakBefore(text.slice(Math.max(done, index - LOOK_BACK), index), index);
    if (at === undefined) continue;
    split += text.slice(done, at);
    breaks.push(split.length);
    split += BREAK;
    done = at;
  }
  if (breaks.length === 0) return undefined;
  return { text: split + text.slice(done), toOriginal: (ranges) => withoutBreaks(ranges, breaks) };
}

/** 이름 앞의 글이 값으로 끝날 때 줄을 나눌 자리. 앞에 값이 없으면 undefined. */
function breakBefore(before: string, nameStart: number): number | undefined {
  const separators = SEPARATORS.exec(before)?.[0] ?? '';
  const value = before.slice(0, before.length - separators.length);
  if (value === '' || (separators !== '' && /[\s:=]$/.test(value))) return undefined;
  // 구분 기호가 없으면 `새비밀번호` 처럼 이어진 낱말이거나 띄어 적은 이름일 때가 많아 영문자나 기호 뒤만 본다.
  return separators === '' && !/[!-~]$/.test(value) ? undefined : nameStart - separators.length;
}

function withoutBreaks(ranges: MaskedRange[], breaks: number[]): MaskedRange[] {
  let passed = 0;
  const original = (position: number): number => {
    while (passed < breaks.length && breaks[passed]! < position) passed += 1;
    return position - passed;
  };
  return ranges.map((range) => ({ ...range, close: '', start: original(range.start), end: original(range.end) }));
}
