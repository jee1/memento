import { describe, expect, it } from 'vitest';
import { toNfc, toNfcInput } from './unicode-nfc.js';

const nfd = (s: string) => s.normalize('NFD');

describe('toNfc', () => {
  it('turns decomposed Hangul and Latin into NFC and leaves compatibility characters alone', () => {
    expect(toNfc(nfd('한글 café'))).toBe('한글 café');
    expect(toNfc('㈜ＡＢ²')).toBe('㈜ＡＢ²');
  });
});

describe('toNfcInput', () => {
  it('normalizes nested text and keeps paths and equality-matched identifiers as given', () => {
    const input = {
      content: nfd('사과나무'),
      record: { decision: nfd('결정 é') },
      attachments: [{ path: nfd('받은/사진.png'), description: nfd('설명') }],
      project_id: nfd('프로젝트'),
      tags: [nfd('태그')],
      key: nfd('키'),
      limit: 5,
      include_metadata: true,
    };
    expect(toNfcInput(input)).toEqual({
      content: '사과나무',
      record: { decision: '결정 é' },
      attachments: [{ path: nfd('받은/사진.png'), description: '설명' }],
      project_id: nfd('프로젝트'),
      tags: [nfd('태그')],
      key: nfd('키'),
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

  it('returns non-plain objects untouched', () => {
    const date = new Date(0);
    expect(toNfcInput({ at: date }).at).toBe(date);
    expect(toNfcInput(null)).toBeNull();
  });
});
