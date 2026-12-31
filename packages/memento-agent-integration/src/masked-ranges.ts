import type { MaskedRange } from './assigned-ranges.js';
import { holdsAnotherValue } from './next-names.js';
import { BLANK, numberEnds, SEPARATORS } from './number-patterns.js';
import { isCodeReference } from './text-redaction-exemptions.js';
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

/** 번호의 앞부분만으로 된 값 */
const NUMBER_FRONT = /^[\d\uff10-\uff19\s()+\-._/:,;|"'`\u2010-\u2015\u2212\uff08\uff09\uff0b\uff0d-\uff0f\uff3f]*$/;
const DATE = String.raw`(?:19|20)\d\d(?:[-./][${BLANK}]?\d|[${BLANK}]?년)`;
/* eslint-disable security/detect-non-literal-regexp -- 이 파일의 고정 상수 조각만 잇는다 */
const DATE_AT = new RegExp(DATE, 'y');
/** 여섯 자리 뒤의 날짜. 여섯 자리 앞에 다른 숫자 토막이 이어지면 번호로 본다. */
const DATE_AFTER_SIX_DIGITS = new RegExp(String.raw`(?<=(?<![\d\uff10-\uff19+\uff0b][${SEPARATORS}]{0,8})\d{6}[\s(]{1,3})${DATE}`, 'y');
/** 여섯 자리와 빈칸이나 빗금으로 떨어뜨려 적은 일곱 자리 */
const SEVEN_AFTER_SIX_DIGITS = new RegExp(String.raw`(?<=\d{6})[\s(/]{1,3}\d{7}(?!\d)`, 'y');
/* eslint-enable security/detect-non-literal-regexp */
const YEAR_LENGTH = 4;

const matchesAt = (pattern: RegExp, text: string, at: number): boolean => {
  pattern.lastIndex = at;
  return pattern.test(text);
};

/**
 * 번호의 가운데에서 끝난 자리를 번호의 끝까지 넓힌다. 날짜의 연도에서 끝나는 자리는 넓히지 않는다.
 * @param whole 그대로 읽어 찾은 자리. 값 하나를 가린 자리는 그 값이 번호의 앞부분일 때만 넓힌다.
 * @param parted 나눠 읽어 찾은 자리. 나눈 줄에는 앞에 적은 `f(` 가 없어, 코드에 적은 참조는 나누기 전의 줄에서 다시 보고 뺀다.
 */
export function coverNumbers(text: string, whole: MaskedRange[], parted: MaskedRange[]): MaskedRange[] {
  const endOf = numberEnds(text);
  const valueOf = ({ start, end }: MaskedRange): string => text.slice(start, end);
  const singleEnds = new Set(whole.filter((range) => !holdsAnotherValue(valueOf(range))).map(({ end }) => end));
  const wholeEnds = new Map(whole.map(({ start, end }) => [start, end]));
  const added = parted.filter(({ start, end }) => wholeEnds.get(start) !== end && !isCodeReference(text, start, end));
  return [...whole, ...added].map((range) => {
    const isSingle = singleEnds.has(range.end);
    if (!NUMBER_FRONT.test(valueOf(range)) && (isSingle || matchesAt(SEVEN_AFTER_SIX_DIGITS, text, range.end))) return range;
    const end = endOf(range.end);
    return matchesAt(isSingle ? DATE_AT : DATE_AFTER_SIX_DIGITS, text, end - YEAR_LENGTH) ? range : { ...range, end };
  });
}
