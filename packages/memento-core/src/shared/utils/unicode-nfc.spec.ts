import { describe, expect, it } from 'vitest';
import { clipMarkRuns, normalizeText, toNfc, toNfcInput, toNfcJson, toNfcJsonText } from './unicode-nfc.js';
import { comparablePromotionContent } from './promotion-content-normalize.js';

const nfd = (s: string) => s.normalize('NFD');

describe('toNfc', () => {
  it('turns decomposed Hangul and Latin into NFC and leaves compatibility characters alone', () => {
    expect(toNfc(nfd('한글 café'))).toBe('한글 café');
    expect(toNfc('㈜ＡＢ²')).toBe('㈜ＡＢ²');
  });
});

describe('결합 문자 상한(30)', () => {
  const marks = (count: number) => '\u0301'.repeat(count);

  it.each([1, 29, 30])('%i개까지는 normalize 와 같다', (count) => {
    const text = `한글 e${marks(count)} ①`;
    expect(toNfc(text)).toBe(text.normalize('NFC'));
    expect(normalizeText(text, 'NFC')).toBe(text.normalize('NFC'));
    expect(normalizeText(text, 'NFKC')).toBe(text.normalize('NFKC'));
    expect(clipMarkRuns(text)).toBe(text);
  });

  it('상한을 넘는 구간은 받은 그대로 두고 앞뒤 글은 맞춘다', () => {
    const run = `e${marks(31)}`;
    const text = `${nfd('앞 é')} ${run}${nfd('사이')}${run}① ${nfd('뒤')}`;
    expect(toNfc(text)).toBe(`앞 é ${run}사이${run}① 뒤`);
    expect(normalizeText(text, 'NFC')).toBe(`앞 é ${run}사이${run}① 뒤`);
    expect(normalizeText(text, 'NFKC')).toBe(`앞 é ${run}사이${run}1 뒤`);
    expect(toNfcInput({ content: text, steps: JSON.stringify([text]) })).toEqual({ content: toNfc(text), steps: JSON.stringify([toNfc(text)]) });
  });

  it('한 번 맞춘 글은 다시 맞춰도 같다', () => {
    // U+0344 와 U+0958 은 맞추면 결합 문자가 늘어난다
    for (const base of ['e', '\u0958', '\u0CC6\u0CD5', '가', '\u2126']) {
      for (const mark of ['\u0301', '\u0344', '\u20D0', '\uFF9E', '\u{1D165}']) {
        for (const count of [15, 29, 30, 31, 32]) {
          const once = toNfc(base + mark.repeat(count) + nfd('각'));
          expect(toNfc(once)).toBe(once);
          const kept = normalizeText(once, 'NFKC');
          expect(normalizeText(kept, 'NFKC')).toBe(kept);
        }
      }
    }
  });

  it('여러 언어와 이모지 글은 normalize 와 같다', () => {
    for (const text of ['훈민정음 옛한글 ᄒᆞᆫ글', 'Tiếng Việt được viết', 'हिन्दी क़लम ज़्यादा', 'ภาษาไทย น้ำ กี่', 'שָׁלוֹם', 'اَلْعَرَبِيَّةُ', 'がぎぐ ﾊﾟﾋﾟ', '👩🏽‍💻 🏴󠁧󠁢󠁥󠁮󠁧󠁿 1️⃣']) {
      expect(toNfc(nfd(text))).toBe(nfd(text).normalize('NFC'));
      expect(normalizeText(text, 'NFKC')).toBe(text.normalize('NFKC'));
      expect(clipMarkRuns(nfd(text))).toBe(nfd(text));
    }
  });

  it('clipMarkRuns 는 구간마다 앞의 30개만 남긴다', () => {
    expect(clipMarkRuns(`e${marks(31)}가${'\u{1D165}'.repeat(40)}나`)).toBe(`e${marks(30)}가${'\u{1D165}'.repeat(30)}나`);
  });
});

describe('toNfcInput', () => {
  it('normalizes nested text and filter values, and keeps paths and identifiers as given', () => {
    const input = {
      content: nfd('사과나무'),
      record: { decision: nfd('결정 é') },
      attachments: [{ path: nfd('받은/사진.png'), description: nfd('설명') }],
      project_id: nfd('프로젝트'),
      tags: [nfd('태그')],
      key: nfd('키'),
      workflow_name: nfd('배포'),
      owner_id: nfd('사람'),
      limit: 5,
      include_metadata: true,
    };
    expect(toNfcInput(input)).toEqual({
      content: '사과나무',
      record: { decision: '결정 é' },
      attachments: [{ path: nfd('받은/사진.png'), description: '설명' }],
      project_id: '프로젝트',
      tags: ['태그'],
      key: '키',
      workflow_name: '배포',
      owner_id: nfd('사람'),
      limit: 5,
      include_metadata: true,
    });
  });

  it('keeps a JSON "__proto__" key as an own property instead of changing the prototype', () => {
    const out = toNfcInput(JSON.parse('{"__proto__": {"admin": true}, "content": "x"}') as Record<string, unknown>);
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.keys(out)).toEqual(['__proto__', 'content']);
    expect((out as { admin?: boolean }).admin).toBeUndefined();
  });

  it('keeps CJK compatibility ideographs that NFC would replace, and still composes the text around them', () => {
    // U+F90A(金, 김으로 읽는 호환 한자)는 NFC 에서 U+91D1 로 바뀐다
    expect('\u{F90A}'.normalize('NFC')).toBe('\u{91D1}');
    const text = `\u{F90A}${'선생'.normalize('NFD')} \u{2F800} ${'café'.normalize('NFD')}`;
    expect(toNfc(text)).toBe('\u{F90A}선생 \u{2F800} café');
  });

  it('comparablePromotionContent matches NFD and NFC forms but keeps compatibility ideographs apart', () => {
    expect(comparablePromotionContent('선생 메모'.normalize('NFD'))).toBe(comparablePromotionContent('선생 메모'));
    expect(comparablePromotionContent('\u{F90A}선생')).not.toBe(comparablePromotionContent('\u{91D1}선생'));
  });

  it('keeps KS X 1001 symbols that NFC would replace (Ω, Å, K signs) like macOS does', () => {
    expect('\u2126\u212B\u212A'.normalize('NFC')).toBe('\u03A9\u00C5K');
    expect(toNfc(`저항 10\u2126 ${'선생'.normalize('NFD')} 1\u212B`)).toBe('저항 10\u2126 선생 1\u212B');
  });

  it('does not merge a JSON escape with a following combining mark in JSON string arguments', () => {
    const steps = JSON.stringify(['줄1\n\u0303줄2']);
    const out = toNfcInput({ content: '선생'.normalize('NFD'), steps, trigger_conditions: steps, reflection_notes: steps });
    expect(out).toEqual({ content: '선생', steps, trigger_conditions: steps, reflection_notes: steps });
    expect(JSON.parse(out.steps)).toEqual(['줄1\n\u0303줄2']);
  });

  it('stores NFD text inside JSON string arguments as NFC, keeping the given layout when it can (#2028)', () => {
    const notes = JSON.stringify({ lessons_learned: nfd('검색 순위') }, null, 2);
    const escaped = JSON.stringify(['\u1100\u1161']).replace(/[\u1100-\u11ff]/g, (c) => `\\u${c.charCodeAt(0).toString(16)}`);
    const out = toNfcInput({ reflection_notes: notes, steps: escaped });
    expect(out.reflection_notes).toBe(JSON.stringify({ lessons_learned: '검색 순위' }, null, 2));
    expect(out.steps).toBe(JSON.stringify(['가']));
  });

  it('keeps numbers, duplicate keys, key order and spacing byte for byte while fixing strings (#2028 review fuzz)', () => {
    const text = (k1: string, k2: string) =>
      `{ "n" : 12345678901234567890, "big":1e400,\n  "k":"${k1}", "k" : "${k2}", "f": -0.10, "e":"x\\n\u0303y" }`;
    const fixed = toNfcJsonText(text(nfd('가'), '\\u1100\\u1161'));
    expect(fixed).toBe(text('가', '가'));
    expect(toNfcJsonText(fixed)).toBe(fixed);
    expect(toNfcJsonText(text('가', '나'))).toBe(text('가', '나'));
  });

  it('fixes a 16M-character string token without a RangeError and keeps the bytes outside it', () => {
    const long = 'a'.repeat(16_000_000);
    const text = (inner: string) => `{ "n" : 12345678901234567890, "s":"${long}${inner}" }`;
    expect(toNfcJsonText(text(nfd('가')))).toBe(text('가'));
  }, 60_000);

  it('leaves an invalid or too deep JSON string argument as text NFC', () => {
    const deep = `${'['.repeat(6000)}"x"${']'.repeat(6000)}`;
    expect(toNfcJsonText(deep)).toBe(deep);
    expect(toNfcJsonText(`{${nfd('깨진')}`)).toBe('{깨진');
  });

  it('passes 3000-deep nested input without a stack overflow and leaves the part past the depth cap as given', () => {
    const leaf = nfd('선생');
    let deep: unknown = leaf;
    for (let i = 0; i < 3000; i++) deep = i % 2 ? { a: deep } : [deep];
    const input = { content: nfd('선생'), extra: deep };
    const out = toNfcInput(input);
    expect(out.content).toBe('선생');
    expect(toNfcJson(deep)).toBeDefined();
    let cur: unknown = out.extra;
    while (typeof cur !== 'string') cur = Array.isArray(cur) ? cur[0] : (cur as { a: unknown }).a;
    expect(cur).toBe(leaf);
  });

  it('normalizes every item of a large array', () => {
    const items = Array.from({ length: 200_000 }, (_, i) => (i % 2 ? nfd('선생') : 'ascii'));
    const out = toNfcInput({ items });
    expect(out.items.every((item) => item === '선생' || item === 'ascii')).toBe(true);
    expect(toNfcJson(items).filter((item) => item === '선생')).toHaveLength(100_000);
  });

  it('toNfcJson keeps a control character followed by a combining mark as two characters', () => {
    // 직렬화한 글에 NFC 를 걸면 \n 의 n 과 U+0303 이 ñ 로 합쳐져 JSON.parse 가 실패한다
    expect(toNfcJson({ a: '\n\u0303' })).toEqual({ a: '\n\u0303' });
    expect(toNfcJson(['\t\u0301', 'e\u0301'])).toEqual(['\t\u0301', 'é']);
  });

  it('toNfcJson composes keys and nested values', () => {
    const nfd = (text: string) => text.normalize('NFD');
    expect(toNfcJson({ [nfd('오류')]: { path: nfd('회의록') } })).toEqual({ 오류: { path: '회의록' } });
  });

  it('returns non-plain objects untouched', () => {
    const date = new Date(0);
    expect(toNfcInput({ at: date }).at).toBe(date);
    expect(toNfcInput(null)).toBeNull();
  });
});
