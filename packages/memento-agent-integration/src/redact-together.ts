/**
 * 한 요청에 함께 싣는 글을 가린다.
 *
 * 글마다 따로 가리면 서로 다른 값이 같은 표식이 되어, 값만 다른 두 글이 같은 글로 보인다.
 * 한 묶음에 같은 규칙의 값이 둘 이상이면 값마다 번호를 붙인다(`[REDACTED:EMAIL#1]`). 같은 값은 같은 번호다.
 * 무엇을 가릴지는 text-redaction.ts 의 규칙이 정하고, 여기서는 표식의 이름만 정한다.
 */
import { redactText, redactWith, type Mark } from './text-redaction.js';

const MARKER = /\[REDACTED:([A-Z_]+)(?:#(\d{1,9}))?\]/g;
/** 임시 표식의 이름과 번호에 쓰는 글자. 낱말이 되지 않아 규칙의 판정을 바꾸지 않는다. */
const TAG = '_ZQZ';
const DIGITS = 'QXZJVWKHFB';

export interface RedactedTogether {
  /** 입력과 같은 순서의 가린 글 */
  texts: string[];
  /** 가린 글에서 옮겨 적은 글의 표식을 원래 값으로 되돌린다. 밖으로 보내는 글에는 쓰지 않는다. */
  restore(text: string): string;
}

interface Masked {
  rule: string;
  /** 표식으로 바뀐 글. 앞선 규칙이 남긴 임시 표식이 들어 있기도 하다. */
  value: string;
}

/**
 * 가리는 동안에는 자리마다 다른 임시 표식(`[REDACTED:EMAIL_ZQZX]`)을 쓰고 바뀐 글을 적어 둔다.
 * 규칙이 읽는 글의 모양은 `[REDACTED:EMAIL]` 일 때와 같다.
 */
class TemporaryMarks {
  private readonly masked: Masked[] = [];

  readonly mark: Mark = ({ rule, value }) => {
    // 이미 같은 규칙으로 가린 자리는 그 표식을 그대로 둔다.
    if (value === `[REDACTED:${rule}]` || (value.startsWith(`[REDACTED:${rule}${TAG}`) && value.indexOf(']') === value.length - 1)) {
      return value;
    }
    const id = String(this.masked.length).replace(/\d/g, (digit) => DIGITS.charAt(Number(digit)));
    this.masked.push({ rule, value });
    return `[REDACTED:${rule}${TAG}${id}]`;
  };

  /** 임시 표식을 rename 이 돌려준 글로 바꾼다. */
  replace(text: string, rename: (masked: Masked) => string): string {
    return text.replace(MARKER, (marker, name: string) => {
      const at = name.indexOf(TAG);
      if (at < 0) return marker;
      const id = name.slice(at + TAG.length).replace(/[A-Z]/g, (letter) => String(DIGITS.indexOf(letter)));
      return rename(this.masked[Number(id)]!);
    });
  }

  original(text: string): string {
    return this.replace(text, ({ value }) => this.original(value));
  }
}

export function redactTogether(originals: readonly string[]): RedactedTogether {
  if (originals.some((text) => text.includes(TAG))) {
    return { texts: originals.map(redactText), restore: (text) => text };
  }
  const marks = new TemporaryMarks();
  const drafts = originals.map((text) => {
    const alone = redactText(text);
    if (alone === text) return alone;
    const draft = redactWith(text, marks.mark);
    // 가리는 자리는 글 하나를 가릴 때와 같고, 되돌리면 원문이다. 둘 중 하나라도 어긋나면 번호 없이 보낸다.
    const exact = marks.replace(draft, ({ rule }) => `[REDACTED:${rule}]`) === alone && marks.original(draft) === text;
    return exact ? draft : alone;
  });

  const valuesByRule = new Map<string, Set<string>>();
  /** 입력에 이미 적혀 있던 표식의 규칙과 가장 큰 번호 */
  const written = new Map<string, number>();
  for (const draft of drafts) {
    const rest = marks.replace(draft, ({ rule, value }) => {
      valuesByRule.set(rule, (valuesByRule.get(rule) ?? new Set()).add(marks.original(value)));
      return '';
    });
    for (const [, rule = '', number = '0'] of rest.matchAll(MARKER)) {
      written.set(rule, Math.max(written.get(rule) ?? 0, Number(number)));
    }
  }

  const markerOf = new Map<string, Map<string, string>>();
  const valueOf = new Map<string, string>();
  for (const [rule, values] of valuesByRule) {
    const first = (written.get(rule) ?? 0) + 1;
    const numbered = values.size > 1 || written.has(rule);
    const names = new Map([...values].map((value, i) => [value, `[REDACTED:${rule}${numbered ? `#${first + i}` : ''}]`]));
    markerOf.set(rule, names);
    for (const [value, name] of names) valueOf.set(name, value);
  }

  return {
    texts: drafts.map((draft) => marks.replace(draft, ({ rule, value }) => markerOf.get(rule)!.get(marks.original(value))!)),
    restore: (text) => text.replace(MARKER, (marker) => valueOf.get(marker) ?? marker),
  };
}
