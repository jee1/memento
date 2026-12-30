import type { MaskedRange } from './assigned-ranges.js';
import { numberEnds } from './number-patterns.js';
import type { Mark } from './text-redaction.js';
import type { RedactionRule } from './types.js';

const MARKER = /\[REDACTED:[A-Z_]+\]/g;
const LETTERS = 26;

/** 규칙 이름과 글자 수가 같은 표식. number 를 글자로 적는다. */
function numberedMarker(rule: RedactionRule, number: number): string {
  let rest = number;
  return `[REDACTED:${rule.replace(/[A-Z]/g, () => {
    const letter = String.fromCharCode(65 + (rest % LETTERS));
    rest = Math.floor(rest / LETTERS);
    return letter;
  })}]`;
}

/**
 * redact 가 가리는 자리를 받은 글의 자리로 찾는다. 자리마다 길이가 같은 다른 표식을 주고, 결과의 표식을 값으로 되돌린다.
 * 되돌린 글이 받은 글과 다르면 undefined.
 */
export function maskedRanges(text: string, redact: (text: string, mark: Mark) => string): MaskedRange[] | undefined {
  const written = new Set<string>(text.match(MARKER));
  const found = new Map<string, { rule: RedactionRule; value: string; added: string }>();
  // owed: 표식 뒤에 새로 적은 따옴표가 part 밖에 있을 때 그 따옴표
  const restore = (part: string): { original: string; ranges: MaskedRange[]; owed: string } => {
    const ranges: MaskedRange[] = [];
    let [original, done, owed] = ['', 0, ''];
    for (const { 0: marker, index } of part.matchAll(MARKER)) {
      const masked = found.get(marker);
      if (!masked) continue;
      original += part.slice(done, index);
      ranges.push({ start: original.length, end: original.length + masked.value.length, open: '', close: masked.added, rule: masked.rule });
      original += masked.value;
      done = index + marker.length;
      if (part.startsWith(masked.added, done)) done += masked.added.length;
      else if (done === part.length) owed = masked.added;
    }
    return { original: original + part.slice(done), ranges, owed };
  };

  let count = 0;
  const draft = redact(text, ({ rule, value, added = '' }) => {
    let marker = numberedMarker(rule, count);
    while (written.has(marker) || found.has(marker)) marker = numberedMarker(rule, count += 1);
    count += 1;
    // 먼저 가린 자리가 값에 들었으면 그 값까지 되돌려 둔다.
    const { original, owed } = restore(value);
    found.set(marker, { rule, value: original, added: added + owed });
    return marker;
  });
  const { original, ranges } = restore(draft);
  return original === text ? ranges : undefined;
}

/** 번호의 가운데에서 끝난 자리를 번호의 끝까지 넓힌다. */
export function coverNumbers(text: string, ranges: MaskedRange[]): MaskedRange[] {
  const endOf = numberEnds(text);
  return ranges.map((range) => ({ ...range, end: endOf(range.end) }));
}
