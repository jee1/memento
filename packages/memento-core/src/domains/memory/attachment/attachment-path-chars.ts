/**
 * 보이지 않는 글자 판정(#1937 spec 4.3, 9.5). 머리 줄 위조 막기, 파일 이름 검사, 조회 줄의 글자 바꾸기가 모두 이 판정 하나를 쓴다.
 * 글자를 하나씩 목록에 더하지 않고 유니코드 범주로 본다. fs 를 쓰지 않는 모듈이라 꺼진 설치에서도 정적으로 불러와도 된다.
 */

import { normalizeText } from '../../../shared/utils/unicode-nfc.js';

/**
 * 보이지 않거나 폭이 없는 글자: 무시 가능(Default_Ignorable, 한글 채움 문자와 변이 선택자 포함), 서식(Cf, 방향 문자와 태그 문자 포함),
 * 제어(Cc), 결합(Mn, Me), 공백과 줄 구분(Zs, Zl, Zp), 범주로는 보이는 기호지만 빈 글리프인 것(점자 빈칸 U+2800, 음표 머리 없음 U+1D159)
 */
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}\p{Mn}\p{Me}\p{Zs}\p{Zl}\p{Zp}\u2800\u{1D159}]/u;
const DEFAULT_IGNORABLE = /\p{Default_Ignorable_Code_Point}/u;
const SPACE = /\p{Zs}/u;
const COMBINING = /[\p{Mn}\p{Me}]/u;
/** 머리 줄 비교에서는 사용자 정의(Co)와 미지정(Cn) 글자도 빈 글리프로 보고 지운다(파일 이름 판정에는 쓰지 않는다) */
const UNRENDERED = /[\p{Co}\p{Cn}]/u;

/** 반각 탁점과 반탁점. NFKC 가 결합 문자로 바꾸므로 그대로 남은 글자도 결합 문자처럼 지운다 */
const HALFWIDTH_VOICED_MARK = /[\uFF9E\uFF9F]/;

/** 짝 없는 UTF-16 대리 글자. 저장(UTF-8)에서 U+FFFD 로 바뀌어 저장 경로와 실제 이름이 어긋나므로 파일 이름에서 거절하고, 비교할 때는 U+FFFD 로 본다 */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATES = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** 파일 이름에 남기는 서식 글자: 이모지의 ZWJ 와 변이 선택자 둘, 페르시아어와 인도계 문자의 ZWNJ */
const NAME_JOINERS = new Set(['\u200C', '\u200D', '\uFE0E', '\uFE0F']);

/** 머리 줄 글자(쌍점, 대괄호, 소괄호)와 닮았지만 NFKC 가 바꾸지 않는 글자 */
const CONFUSABLES: Record<string, string> = {
  '\u2236': ':', '\uA789': ':', '\u02D0': ':', '\u02F8': ':', '\u0589': ':', '\u05C3': ':', '\u0703': ':', '\u0704': ':',
  '\u2045': '[', '\u3014': '[', '\u3018': '[', '\u301A': '[', '\u27E6': '[', '\u2772': '[', '\u298B': '[', '\u298D': '[', '\u298F': '[',
  '\u2046': ']', '\u3015': ']', '\u3019': ']', '\u301B': ']', '\u27E7': ']', '\u2773': ']', '\u298C': ']', '\u298E': ']', '\u2990': ']',
  '\u2768': '(', '\u276A': '(', '\u2985': '(', '\u2E28': '(', '\uFD3E': '(',
  '\u2769': ')', '\u276B': ')', '\u2986': ')', '\u2E29': ')', '\uFD3F': ')',
};

export function isInvisibleChar(ch: string): boolean {
  return INVISIBLE.test(ch);
}

/**
 * 머리 줄 비교에 쓰는 눈으로 읽히는 꼴. NFKC 와 닮은 글자 바꾸기 뒤 보이지 않는 글자와 공백을 모두 지운다.
 * 빈 글리프가 공백 자리에 와도(「호출자 설명:」 의 공백 대신 점자 빈칸) 같은 꼴이 된다. 거짓 양성은 머리 모양(본문 쪽)을 좁혀 막는다
 */
export function visibleForm(text: string): string {
  let out = '';
  for (const raw of normalizeText(text.replace(LONE_SURROGATES, '\uFFFD'), 'NFKC')) {
    const ch = CONFUSABLES[raw] ?? raw;
    if (!INVISIBLE.test(ch) && !UNRENDERED.test(ch) && !HALFWIDTH_VOICED_MARK.test(ch)) out += ch;
  }
  return out;
}

/**
 * 파일 이름에 둘 수 없는 글자. 보이지 않는 글자 가운데 공백(Zs, macOS 화면 캡처 이름의 U+202F), NFD 이름의 결합 문자
 * (무시 가능 글자는 빼서 변이 선택자 256개와 CGJ 로 숨긴 자료를 막는다), NAME_JOINERS 만 남긴다
 */
function isUnsafePathChar(ch: string): boolean {
  if (!INVISIBLE.test(ch) || NAME_JOINERS.has(ch) || SPACE.test(ch)) return false;
  return !(COMBINING.test(ch) && !DEFAULT_IGNORABLE.test(ch));
}

export function hasUnsafePathChar(text: string): boolean {
  if (LONE_SURROGATE.test(text)) return true;
  for (const ch of text) if (isUnsafePathChar(ch)) return true;
  return false;
}

/** 내보낼 때 파일 이름의 둘 수 없는 글자를 U+FFFD 로 바꾼다 */
export function replaceUnsafePathChars(text: string): string {
  return Array.from(text, (ch) => (isUnsafePathChar(ch) ? '\uFFFD' : ch)).join('');
}
