/**
 * 보이지 않는 글자 판정(#1937 spec 4.3, 9.5). 머리 줄 위조 막기, 파일 이름 검사, 조회 줄의 글자 바꾸기가 모두 이 판정 하나를 쓴다.
 * 글자를 하나씩 목록에 더하지 않고 유니코드 범주로 본다. fs 를 쓰지 않는 모듈이라 꺼진 설치에서도 정적으로 불러와도 된다.
 */

/**
 * 보이지 않거나 폭이 없는 글자: 무시 가능(Default_Ignorable, 한글 채움 문자 포함), 서식(Cf, 방향 문자와 태그 문자 포함),
 * 제어(Cc), 결합(Mn, Me), 공백과 줄 구분(Zs, Zl, Zp), 범주로는 보이는 기호지만 빈 글리프인 것(점자 빈칸 U+2800, 음표 머리 없음 U+1D159)
 */
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}\p{Mn}\p{Me}\p{Zs}\p{Zl}\p{Zp}\u2800\u{1D159}]/u;

/**
 * 파일 이름에는 남겨도 되는 보이지 않는 글자: 공백(Zs, macOS 화면 캡처 이름의 U+202F 포함), NFD 이름의 결합 문자(Mn, Me),
 * 이모지 이름의 ZWJ 와 변이 선택자. 파일 이름은 조회 줄에서 늘 「첨부 N: 」 뒤에 와서 머리 줄이 될 수 없다
 */
const PATH_KEEP = /[\p{Zs}\p{Mn}\p{Me}]/u;
const EMOJI_JOINERS = new Set(['\u200D', '\uFE0E', '\uFE0F']);

export function isInvisibleChar(ch: string): boolean {
  return INVISIBLE.test(ch);
}

/** 눈으로 읽히는 꼴. NFKC(전각 괄호 같은 닮은 글자를 한 꼴로) 뒤 보이지 않는 글자를 모두 지운다. 머리 줄 비교에 쓴다 */
export function visibleForm(text: string): string {
  return Array.from(text.normalize('NFKC')).filter((ch) => !INVISIBLE.test(ch)).join('');
}

/** 파일 이름에 둘 수 없는 글자: 줄 구분, 제어, 방향, 태그, 제로폭, 한글 채움, 점자 빈칸 등 */
export function isUnsafePathChar(ch: string): boolean {
  return INVISIBLE.test(ch) && !PATH_KEEP.test(ch) && !EMOJI_JOINERS.has(ch);
}

export function hasUnsafePathChar(text: string): boolean {
  for (const ch of text) if (isUnsafePathChar(ch)) return true;
  return false;
}

/** 내보낼 때 파일 이름의 둘 수 없는 글자를 U+FFFD 로 바꾼다 */
export function replaceUnsafePathChars(text: string): string {
  return Array.from(text, (ch) => (isUnsafePathChar(ch) ? '\uFFFD' : ch)).join('');
}
