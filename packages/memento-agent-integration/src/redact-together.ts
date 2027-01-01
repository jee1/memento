/**
 * 한 요청에 함께 싣는 글을 가린다.
 *
 * 글마다 따로 가리면 서로 다른 값이 같은 표식이 되어, 값만 다른 두 글이 같은 글로 보인다.
 * 한 묶음에 같은 규칙의 값이 둘 이상이면 값마다 번호를 붙인다(`[REDACTED:EMAIL#1]`). 같은 값은 같은 번호다.
 * 무엇을 가릴지는 text-redaction.ts 와 outbound-patterns.ts 의 규칙이 정하고, 여기서는 표식의 이름만 정한다.
 * 글을 읽는 일(prepareRedaction)과 번호를 붙이는 일(combineRedactions)을 나눠, 여러 묶음에 드는 글을 한 번만 읽는다.
 */
import { redactOutboundText, redactOutboundWith } from './outbound-patterns.js';
import type { Mark } from './text-redaction.js';

const MARKER = /\[REDACTED:([A-Z_]+)(?:#(\d{1,9}))?\]/g;
/** 임시 표식의 이름과 번호에 쓰는 글자. 낱말이 되지 않아 규칙의 판정을 바꾸지 않는다. */
const TAG = '_ZQZ';
const DIGITS = 'QXZJVWKHFB';

export interface RedactedTogether {
  /** 입력과 같은 순서의 가린 글 */
  texts: string[];
  /** 가린 글에서 옮겨 적은 글의 표식을 원래 값으로 되돌린다. 밖으로 보내는 글에는 쓰지 않는다. */
  restore(text: string): string;
  /** texts 의 한 글에서 가린 자리를 차례로 준다. 자리는 `restore(text)` 에서 센다. */
  spans(text: string): MaskedSpan[];
}

/** 원래 글의 [start, end) 가 marker 로 바뀌었다. */
export interface MaskedSpan {
  start: number;
  end: number;
  marker: string;
}

/** value 는 표식으로 바뀔 원래 글, around 는 표식 앞뒤에 새로 적은 따옴표다. */
interface Masked {
  rule: string;
  value: string;
  around: string;
}

/** 가릴 자리를 찾아 둔 글 */
export interface PreparedText {
  /** 그대로 두는 글과 가릴 값을 원문의 순서로 늘어놓은 것 */
  readonly parts: ReadonlyArray<string | Masked>;
  /** 원문에 이미 적혀 있던 표식의 규칙과 가장 큰 번호 */
  readonly written: ReadonlyMap<string, number>;
}

/**
 * 가리는 동안에는 자리마다 다른 임시 표식(`[REDACTED:EMAIL_ZQZX]`)을 쓰고 바뀐 글을 적어 둔다.
 * 규칙이 읽는 글의 모양은 `[REDACTED:EMAIL]` 일 때와 같다.
 */
class TemporaryMarks {
  /** value 에는 앞선 규칙이 남긴 임시 표식이 들어 있기도 하다. */
  private readonly masked: Masked[] = [];

  readonly mark: Mark = ({ rule, value, around = '' }) => {
    // 이미 같은 규칙으로 가린 자리는 그 표식을 그대로 둔다.
    if (value === `[REDACTED:${rule}]` || (value.startsWith(`[REDACTED:${rule}${TAG}`) && value.indexOf(']') === value.length - 1)) {
      return value;
    }
    const id = String(this.masked.length).replace(/\d/g, (digit) => DIGITS.charAt(Number(digit)));
    this.masked.push({ rule, value, around });
    return `[REDACTED:${rule}${TAG}${id}]`;
  };

  /** 임시 표식의 자리를 원래 값으로 바꿔 나눈다. */
  split(draft: string): Array<string | Masked> {
    const parts: Array<string | Masked> = [];
    let done = 0;
    for (const { 0: marker, 1: name = '', index } of draft.matchAll(MARKER)) {
      const at = name.indexOf(TAG);
      if (at < 0) continue;
      const id = name.slice(at + TAG.length).replace(/[A-Z]/g, (letter) => String(DIGITS.indexOf(letter)));
      const { rule, value, around } = this.masked[Number(id)]!;
      parts.push(draft.slice(done, index - around.length), { rule, value: this.split(value).map(valueOf).join(''), around });
      done = index + marker.length + around.length;
    }
    return [...parts, draft.slice(done)];
  }
}

const valueOf = (part: string | Masked): string => (typeof part === 'string' ? part : part.value);
const plainOf = (part: string | Masked): string => (typeof part === 'string' ? part : `${part.around}[REDACTED:${part.rule}]${part.around}`);

export function prepareRedaction(text: string): PreparedText {
  const alone = redactOutboundText(text);
  if (alone === text || text.includes(TAG)) return prepared([alone]);
  const marks = new TemporaryMarks();
  const parts = marks.split(redactOutboundWith(text, marks.mark));
  // 가리는 자리는 글 하나를 가릴 때와 같고, 되돌리면 원문이다. 둘 중 하나라도 어긋나면 번호 없이 보낸다.
  const isExact = parts.map(valueOf).join('') === text
    && parts.map(plainOf).join('') === alone;
  return prepared(isExact ? parts : [alone]);
}

function prepared(parts: PreparedText['parts']): PreparedText {
  const written = new Map<string, number>();
  for (const part of parts) {
    if (typeof part !== 'string') continue;
    for (const [, rule = '', number = '0'] of part.matchAll(MARKER)) {
      written.set(rule, Math.max(written.get(rule) ?? 0, Number(number)));
    }
  }
  return { parts, written };
}

const PUNCTUATION = '.,:;…。';
const [OPENERS, CLOSERS] = ['([{「『【〈《', ')]}」』】〉》'];

/** 값 끝에 붙은 문장 부호와 짝 없는 닫는 괄호를 뺀 글 */
function withoutTail(value: string): string {
  let end = value.length;
  const unpaired = new Map<string, number>();
  const countUnpaired = (closer: string): number => {
    const opener = OPENERS.charAt(CLOSERS.indexOf(closer));
    return value.split(closer).length - value.split(opener).length;
  };
  for (; end > 1; end -= 1) {
    const last = value.charAt(end - 1);
    if (PUNCTUATION.includes(last)) continue;
    if (!CLOSERS.includes(last)) break;
    const left = unpaired.get(last) ?? countUnpaired(last);
    if (left <= 0) break;
    unpaired.set(last, left - 1);
  }
  return value.slice(0, end);
}

/**
 * 값마다 표식에 쓸 글을 정한다. 뒤에 붙은 문장 부호만 다른 값이 한 묶음에 함께 있으면 부호를 뺀 글을 쓰고 부호는 글에 남긴다.
 * 부호가 값의 일부인지 알 수 없는 자리(혼자 있는 값, 따옴표나 `@` 앞의 값)에서는 부호까지 가린다.
 */
function sharedValues(texts: readonly PreparedText[]): (found: Masked) => string {
  const keyOf = (rule: string, value: string): string => `${rule} ${value}`;
  const whole = new Set<string>();
  const found = new Map<string, { rule: string; value: string; core: string }>();
  for (const { parts } of texts) {
    parts.forEach((part, i) => {
      if (typeof part === 'string') return;
      const key = keyOf(part.rule, part.value);
      if (!found.has(key)) found.set(key, { ...part, core: withoutTail(part.value) });
      const after = parts[i + 1] as string;
      if (after === '' ? i + 2 < parts.length : !/^[\s,.;:)\]}]/.test(after)) whole.add(key);
    });
  }
  const spellings = new Map<string, number>();
  for (const [key, { rule, value, core }] of found) {
    if (core === value || !whole.has(key)) spellings.set(keyOf(rule, core), (spellings.get(keyOf(rule, core)) ?? 0) + 1);
  }
  return ({ rule, value }) => {
    const key = keyOf(rule, value);
    const { core } = found.get(key)!;
    return !whole.has(key) && spellings.get(keyOf(rule, core))! > 1 ? core : value;
  };
}

/** 가린 글의 앞 chars 자를 만드는 데 드는 부분. 짝수 자리는 글, 홀수 자리는 값이고, 값으로 끝나면 그 뒤의 글까지 남긴다. */
function startOf({ parts, written }: PreparedText, chars: number): PreparedText {
  let count = 0;
  for (let length = 0; count < parts.length && length < chars; count += 1) {
    length += plainOf(parts[count]!).length;
  }
  return { parts: parts.slice(0, count | 1), written };
}

/** 한 요청에 싣는 글끼리 번호를 맞춘다. chars 를 주면 글마다 앞 chars 자만 만들고, 번호도 그 안의 값으로 정한다. */
export function combineRedactions(whole: readonly PreparedText[], chars = Infinity): RedactedTogether {
  const texts = whole.map((text) => startOf(text, chars));
  const written = new Map<string, number>();
  for (const [rule, number] of texts.flatMap((text) => [...text.written])) {
    written.set(rule, Math.max(written.get(rule) ?? 0, number));
  }
  const shared = sharedValues(texts);
  const valuesByRule = new Map<string, Set<string>>();
  for (const part of texts.flatMap(({ parts }) => parts)) {
    if (typeof part !== 'string') valuesByRule.set(part.rule, (valuesByRule.get(part.rule) ?? new Set()).add(shared(part)));
  }

  const markerOf = new Map<string, Map<string, string>>();
  const originalOf = new Map<string, string>();
  for (const [rule, values] of valuesByRule) {
    const first = (written.get(rule) ?? 0) + 1;
    const isNumbered = values.size > 1 || written.has(rule);
    const names = new Map([...values].map((value, i) => [value, `[REDACTED:${rule}${isNumbered ? `#${first + i}` : ''}]`]));
    markerOf.set(rule, names);
    for (const [value, name] of names) originalOf.set(name, value);
  }

  // 따옴표를 새로 적은 표식. 받은 글에도 따옴표가 있던 값은 뺀다.
  const aroundOf = new Map<string, string>();
  for (const part of texts.flatMap(({ parts }) => parts)) {
    if (typeof part === 'string') continue;
    const marker = markerOf.get(part.rule)!.get(shared(part))!;
    aroundOf.set(marker, (aroundOf.get(marker) ?? part.around) === part.around ? part.around : '');
  }

  /** 표식과 표식에 새로 적은 따옴표의 자리 */
  const markersIn = (text: string): Array<{ marker: string; original: string; start: number; end: number }> =>
    [...text.matchAll(MARKER)].flatMap(({ 0: marker, index }) => {
      const original = originalOf.get(marker);
      if (original === undefined) return [];
      const around = aroundOf.get(marker) ?? '';
      const [start, end] = [index - around.length, index + marker.length];
      const isAround = start >= 0 && text.startsWith(around, start) && text.startsWith(around, end);
      return [{ marker, original, start: isAround ? start : index, end: isAround ? end + around.length : end }];
    });
  const restore = (text: string): string => {
    let [restored, done] = ['', 0];
    for (const { original, start, end } of markersIn(text)) {
      restored += text.slice(done, start) + original;
      done = end;
    }
    return restored + text.slice(done);
  };
  return {
    texts: texts.map(({ parts }) => parts.map((part) => {
      if (typeof part === 'string') return part;
      const value = shared(part);
      return part.around + markerOf.get(part.rule)!.get(value)! + part.around + part.value.slice(value.length);
    }).join('').slice(0, chars)),
    restore,
    spans: (text) => {
      let shift = 0; // 되돌린 글의 자리와 가린 글의 자리의 차이
      return markersIn(text).map(({ marker, original, start, end }) => {
        const from = start + shift;
        shift += original.length - (end - start);
        return { start: from, end: from + original.length, marker };
      });
    },
  };
}

export function redactTogether(originals: readonly string[]): RedactedTogether {
  return combineRedactions(originals.map(prepareRedaction));
}
