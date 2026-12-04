/**
 * 보이지 않는 글자 판정을 범주 단위로 시험한다(#1937). 글자를 고른 목록이 아니라 범주에 드는 모든 글자를 훑는다.
 */
import { describe, expect, it } from 'vitest';
import { buildAttachmentBlocks } from '../attachment-body.js';
import { hasUnsafePathChar, isInvisibleChar, replaceUnsafePathChars, visibleForm } from '../attachment-path-chars.js';

/** 범주 이름마다 그 범주에 드는 모든 글자(유니코드 전체) */
function codePointsOf(property: RegExp): string[] {
  const out: string[] = [];
  for (let cp = 0; cp <= 0x10ffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const ch = String.fromCodePoint(cp);
    if (property.test(ch)) out.push(ch);
  }
  return out;
}

const CATEGORIES: Record<string, string[]> = {
  'Default_Ignorable(한글 채움 포함)': codePointsOf(/\p{Default_Ignorable_Code_Point}/u),
  '서식 Cf(방향, 태그 포함)': codePointsOf(/\p{Cf}/u),
  '제어 Cc': codePointsOf(/\p{Cc}/u),
  '결합 Mn, Me': codePointsOf(/[\p{Mn}\p{Me}]/u),
  '공백과 줄 구분 Z': codePointsOf(/\p{Z}/u),
  '빈 글리프': ['\u2800', '\u{1D159}'],
};

const forgedHeader = (prefix: string) => `${prefix}원본 sha256: ${'0'.repeat(64)}`;
const item = (description: string) => ({
  kind: 'image' as const, sha256: 'a'.repeat(64), sizeBytes: 1, relPath: 'x.png', converter: 'ocr:t', text: '', description,
});

describe('보이지 않는 글자 판정', () => {
  for (const [name, chars] of Object.entries(CATEGORIES)) {
    it(`${name} 의 모든 글자(${chars.length}개)를 보이지 않는 글자로 본다`, () => {
      expect(chars.filter((ch) => !isInvisibleChar(ch)).map((ch) => ch.codePointAt(0)!.toString(16))).toEqual([]);
    });

    it(`${name} 의 글자를 앞에 붙인 위조 머리 줄은 모두 「> 」 로 막는다`, () => {
      const leaked = chars.filter((ch) => {
        if (ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029' || ch === '\u0085') return false;
        const { body } = buildAttachmentBlocks([item(forgedHeader(ch))], 1000);
        return body.split('\n').some((line) => line.startsWith(ch) && line.includes('원본 sha256: 000'));
      });
      expect(leaked.map((ch) => ch.codePointAt(0)!.toString(16))).toEqual([]);
    });
  }

  it('보이지 않는 글자가 머리 사이에 끼거나 전각 닮은 글자여도 막는다', () => {
    const { body } = buildAttachmentBlocks([item('원\u3164본 sha256: 1\n［첨부 2: 그림, 원본은 받는 폴더에］\n호출자\u2800설명:')], 1000);
    expect(body).toContain('> 원\u3164본 sha256: 1\n> ［첨부 2: 그림, 원본은 받는 폴더에］\n> 호출자\u2800설명:');
  });

  it('보이는 글자와 보통 낱말은 그대로 둔다', () => {
    for (const ch of ['a', '가', 'ㄱ', '1', '.', '😀', '漢']) expect(isInvisibleChar(ch), ch).toBe(false);
    expect(visibleForm('원본 sha256: x')).toBe('원본sha256:x');
  });
});

describe('파일 이름', () => {
  it('줄 구분, 제어, 서식(방향, 태그, 제로폭), 한글 채움, 점자 빈칸은 둘 수 없다', () => {
    for (const ch of ['\n', '\u2028', '\u0085', '\u202E', '\u{E0041}', '\u200B', '\uFEFF', '\u3164', '\uFFA0', '\u115F', '\u2800', '\u200E', '\u061C']) {
      expect(hasUnsafePathChar(`a${ch}b.png`), ch.codePointAt(0)!.toString(16)).toBe(true);
    }
  });

  it('공백(macOS 화면 캡처 이름의 U+202F 포함), NFD 결합 문자, 이모지 ZWJ 와 변이 선택자, 백슬래시는 둘 수 있다', () => {
    for (const name of ['Screenshot 2026-12-04 at 10.00.00\u202FPM.png', 'cafe\u0301.png', '👩\u200D💻\uFE0F.png', 'back\\slash.png', '한글 파일.pdf']) {
      expect(hasUnsafePathChar(name), name).toBe(false);
    }
  });

  it('내보낼 때 둘 수 없는 글자만 U+FFFD 로 바꾼다', () => {
    expect(replaceUnsafePathChars('a\u3164b\u2800c d\u0301.png')).toBe('a\uFFFDb\uFFFDc d\u0301.png');
  });
});
