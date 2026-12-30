/**
 * 다음 이름이 시작하는 자리.
 *
 * 값은 다음 이름 앞에서 끝난다. 규칙마다 값의 끝을 따로 정하지 않고, 규칙을 돌리기 전에 그 자리에 빈칸 하나를 끼워
 * 모든 규칙이 같은 자리에서 값을 끝내게 한다. 끼운 빈칸은 끝나면 뺀다.
 * 문장이나 명령에서 비밀을 부르는 이름을 규칙에 더하면 SPACED_NAME 에도 더한다.
 */

const KEY_KIND = '(?:API|인증|접속|비밀|액세스|보안)';
/** 문장에서 비밀 값 앞에 오는 한글 이름 */
export const KOREAN_NAME = String.raw`비밀번호|비번|패스워드|암호|토큰|시크릿|${KEY_KIND}\s?키`;
/** 값과 붙여 적은 한글 이름. 한글을 값으로 읽지 않는 문장 규칙은 여기서도 값을 끝낸다. */
export const GLUED_NAME = String.raw`(?:${KOREAN_NAME}|주민(?:등록)?\s?번호)(?:\s?[:=]|[는은](?=[!-~]))`;
/**
 * 값과 사이를 띄어 적거나 이름 안에 빈칸이 든 이름. 빈칸 없이 적은 `이름:값` 은 앞의 값과 한 낱말로 가린다.
 * `authorization=Bearer 값` 처럼 `:` 나 `=` 바로 뒤의 `Bearer` 는 다음 이름이 아니라 그 값의 첫머리다.
 */
// eslint-disable-next-line security/detect-non-literal-regexp -- 이 파일의 고정 상수 조각만 잇는다
const SPACED_NAME = new RegExp([
  String.raw`(?:${KOREAN_NAME}|주민(?:등록)?\s?번호)(?:는|은|가|이|를|을|[:=])?\s`,
  String.raw`${KEY_KIND}\s키`,
  String.raw`(?<!\w)pass(?:word|code|phrase)\s{1,3}is(?:\s?:)?\s`,
  String.raw`(?<=[,;/|)\]}.>"'\x60&(])(?:\w{1,40}_)?pass["']?\s{0,3}[:=]\s`,
  String.raw`(?<![:=]>?|\w)bearer\s|(?<!\w)curl\s`,
  String.raw`--(?:[a-z0-9]{1,20}-){0,3}(?:password|passwd|token|secret(?:-(?:access-)?key)?|access-key|api-?key)\s`,
].join('|'), 'gi');
const SEPARATOR = String.raw`(?:<br\s?\/?>|[,;/|)\]}.])`;
/** 값이 끝나는 자리. 여는 따옴표와 한글 낱말, `is:` 뒤, 이미 가린 자리의 표식 안에서는 나누지 않는다. */
const VALUE_END = String.raw`(?<!\[REDACTED:[^\s\]]{0,80}|\bis\s?:)(?<=[^\s가-힣"'\x60]|[^\s:=([{,"'\x60\\](?:\\{0,4}["'\x60]){1,3})`;
/** 이름 바로 앞의 구분 기호 */
// eslint-disable-next-line security/detect-non-literal-regexp -- 이 파일의 고정 상수 조각만 잇는다
const SEPARATORS = new RegExp(`${VALUE_END}${SEPARATOR}{0,3}$`, 'i');
/** 이름을 따옴표로 쌌을 때의 구분 기호와 여는 따옴표 */
// eslint-disable-next-line security/detect-non-literal-regexp -- 이 파일의 고정 상수 조각만 잇는다
const SEPARATORS_AND_QUOTE = new RegExp(String.raw`${VALUE_END}${SEPARATOR}{1,3}\(?\\{0,4}["'\x60]$`, 'i');
const MAX_BEFORE = 128;
/** 끼워 넣을 빈칸의 후보. 글에 없는 것을 쓴다. */
const RARE_SPACES = ['\u1680', '\u205f', '\u2008', '\u2006', '\u2005', '\u2004', '\u200a'];
/** 끼운 빈칸 바로 앞. 짧게 잘린 값은 이 앞에서만 읽고, 이은 글로 판정한다. */
export const CUT = `(?=[${RARE_SPACES.join('')}])`;

/** 값 가운데 끼운 빈칸을 뺀다. 따옴표로 싼 값은 끼운 빈칸을 넘어 한 값으로 읽는다. */
export function withoutRareSpaces(value: string): string {
  return RARE_SPACES.reduce((text, space) => text.replaceAll(space, ''), value);
}

const MAX_GLUED = 128;

const OPENERS: Record<string, string> = { ')': '(', ']': '[', '}': '{' };

/** 구분 기호의 첫머리에서 값 안의 괄호를 닫는 글자 수. `${이름}`, `목록[0]`, `읽기()` 의 닫는 괄호는 값이다. */
function closersOf(word: string, separators: string): number {
  let count = 0;
  for (let opener = OPENERS[separators.charAt(count)]; opener; opener = OPENERS[separators.charAt(count)]) {
    const value = word + separators.slice(0, count);
    if (value.split(opener).length <= value.split(separators.charAt(count)).length) break;
    const opened = value.lastIndexOf(opener);
    // `(이름=값)` 의 닫는 괄호는 값이 아니다. `${이름:-값}` 과 `{{이름}}` 은 값이다.
    if (/[:=]/.test(value.slice(opened)) && !/[${]\{/.test(value.slice(Math.max(0, opened - 1), opened + 1))) break;
    count += 1;
  }
  return count;
}

/** 이름 앞에서 값에 붙은 구분 기호. 앞에 값이 없으면 undefined 다. */
function separatorsBefore(text: string, from: number, index: number): string | undefined {
  if (index === 0 || /\s/.test(text.charAt(index - 1))) return undefined;
  const before = text.slice(Math.max(from, index - MAX_BEFORE), index);
  const separators = (SEPARATORS_AND_QUOTE.exec(before) ?? SEPARATORS.exec(before))?.[0];
  if (!separators) return separators;
  const word = /\S*$/.exec(before.slice(0, before.length - separators.length))?.[0] ?? '';
  return separators.slice(closersOf(word, separators));
}

/**
 * 다음 이름 앞에 끼운 빈칸. 끼울 자리가 없으면 빈 글이다.
 * @param original 번호를 묶기 전의 글. 끼울 빈칸은 이 글에 없는 것으로 고른다.
 */
export function splitBeforeNames(text: string, original: string): { text: string; space: string } {
  const space = RARE_SPACES.find((candidate) => !original.includes(candidate)) ?? '';
  let [split, done] = ['', 0];
  if (space) {
    for (const { index } of text.matchAll(SPACED_NAME)) {
      const separators = separatorsBefore(text, done, index);
      if (separators === undefined) continue;
      split += text.slice(done, index - separators.length) + space;
      done = index - separators.length;
    }
  }
  return done === 0 ? { text, space: '' } : { text: split + text.slice(done), space };
}

/** 값이 끼운 빈칸에서 끝났으면 그 뒤에 붙어 있던 글을 돌려준다. 글에 원래 있던 빈칸은 세지 않는다. */
export function gluedAfter(text: string, end: number, space: string): string | undefined {
  if (!space || text.charAt(end) !== space) return undefined;
  return /^\S*/.exec(text.slice(end, end + MAX_GLUED).replaceAll(space, ''))?.[0];
}

/** 다음 이름 앞에서 끝난 값에 남은 구분 기호. 부호뿐인 값에서는 빈 글이고, 이미 가린 자리의 닫는 괄호는 세지 않는다. */
export function separatorsAtEnd(value: string): string {
  const separators = /(?<!\[REDACTED:[^\s\]]{0,80})(?:<br\s?\/?>|[,;/|()[\]{}.*&])+$/i.exec(value)?.[0] ?? '';
  if (separators.length === value.length) return '';
  return separators.slice(closersOf(value.slice(0, value.length - separators.length), separators));
}
