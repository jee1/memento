/**
 * 다음 이름이 시작하는 자리.
 *
 * 값은 다음 이름 앞에서 끝난다. 규칙마다 값의 끝을 따로 정하지 않고, 규칙을 돌리기 전에 그 자리에 빈칸 하나를 끼워
 * 모든 규칙이 같은 자리에서 값을 끝내게 한다. 끼운 빈칸은 끝나면 뺀다.
 * 문장이나 명령에서 비밀을 부르는 이름을 규칙에 더하면 SPACED_NAME 에도 더한다.
 */

/** 문장에서 비밀 값 앞에 오는 한글 이름 */
export const KOREAN_NAME = String.raw`비밀번호|비번|패스워드|암호|토큰|시크릿|(?:API|인증|접속|비밀|액세스|보안)\s?키`;
/**
 * 값과 사이를 띄어 적은 이름. 붙여 적은 `이름:값` 은 앞의 값과 한 낱말로 가린다.
 * `authorization=Bearer 값` 처럼 `:` 나 `=` 바로 뒤의 `Bearer` 는 다음 이름이 아니라 그 값의 첫머리다.
 */
const SPACED_NAME = [
  String.raw`(?:${KOREAN_NAME})(?:는|은|가|이|를|을|[:=])?\s`,
  String.raw`(?<!\w)pass(?:word|code|phrase)\s{1,3}is(?:\s?:)?\s`,
  String.raw`(?<![:=]>?|\w)bearer\s|(?<!\w)curl\s`,
  String.raw`--(?:[a-z0-9]{1,20}-){0,3}(?:password|passwd|token|secret(?:-(?:access-)?key)?|access-key|api-?key)\s`,
].join('|');
/** 다음 이름과 그 앞의 구분 기호. 여는 따옴표와 한글 낱말, `is:` 뒤, 이미 가린 자리의 표식 안에서는 나누지 않는다. */
// eslint-disable-next-line security/detect-non-literal-regexp -- 이 파일의 고정 상수 조각만 잇는다
const NEXT_NAME = new RegExp(
  String.raw`(?<!\[REDACTED:[^\s\]]{0,80}|\bis\s?:)(?<=[^\s가-힣"'\x60]|[^\s:=([{,"'\x60\\](?:\\{0,4}["'\x60]){1,3})(?:<br\s?\/?>|[,;/|)\]}.]){0,3}(?=${SPACED_NAME})`,
  'gi',
);
/** 끼워 넣을 빈칸의 후보. 글에 없는 것을 쓴다. */
const RARE_SPACES = ['\u1680', '\u205f', '\u2008', '\u2006', '\u2005', '\u2004', '\u200a', '\u2029', '\v', '\f'];

const MAX_GLUED = 128;

/** 다음 이름 앞에 끼운 빈칸. 끼울 자리가 없으면 빈 글이다. */
export function splitBeforeNames(text: string): { text: string; space: string } {
  const space = RARE_SPACES.find((candidate) => !text.includes(candidate)) ?? '';
  const split = text.replace(NEXT_NAME, (separators) => space + separators);
  return split === text ? { text, space: '' } : { text: split, space };
}

/** 값이 끼운 빈칸에서 끝났으면 그 뒤에 붙어 있던 글을 돌려준다. */
export function gluedAfter(text: string, end: number, space: string | undefined): string | undefined {
  if (space === undefined || !RARE_SPACES.includes(space)) return undefined;
  return /^\S*/.exec(text.slice(end, end + MAX_GLUED).replaceAll(space, ''))?.[0];
}
