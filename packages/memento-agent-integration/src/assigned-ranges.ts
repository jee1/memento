/**
 * 이름이 붙은 값의 자리를 이름마다 따로 구한다.
 *
 * 값 안에서 다른 이름이 시작하면 그 이름의 값이 앞 값의 끝을 넘기도 한다. 이름을 규칙 순서대로 보고,
 * 본 값은 같은 길이의 채움 글자로 바꿔 다음 이름이 그 자리를 한 덩이로 읽게 한다. 그대로 두는 따옴표 글도 같다.
 */
import type { RedactionRule } from './types.js';

export type MaskedRange = { start: number; end: number; masked: string; rule: RedactionRule };
/** 이름과 구분, 그 뒤의 값. index 는 이름이 시작하는 자리다. */
export type AssignedValue = { index: number; name: string; separator: string; value: string; rule: RedactionRule };

const FILL = ']';
const FILLED = /^\]+$/;
const VALUE = String.raw`("[^"]*"|'[^']*'|[^\s,;]+)`;

function assignment(name: string, scheme = ''): RegExp {
  // eslint-disable-next-line security/detect-non-literal-regexp -- 이 파일의 고정 상수 조각만 잇는다
  return new RegExp(String.raw`(${name})(\s*[:=]\s*${scheme})${VALUE}`, 'gi');
}

const NAMED_VALUES: Array<[RedactionRule, RegExp]> = [
  ['API_KEY', assignment(String.raw`(?<![A-Za-z0-9])api(?:[_-]|\s)?key`)],
  ['TOKEN', assignment(String.raw`\b(?:(?:(?:access|auth)(?:[_-]|\s)?)?token|bearer)`)],
  ['TOKEN', assignment(String.raw`\bauthorization`, String.raw`(?:Bearer\s+)?`)],
  ['PASSWORD', assignment(String.raw`\b(?:password|passwd|pwd)`)],
  ['CREDENTIAL', assignment(String.raw`(?:\b(?:credentials?|key)|secret\w{0,200})`)],
];

function render(value: string, rule: RedactionRule): string {
  const quote = /^(["'])[\s\S]*\1$/.exec(value)?.[1] ?? '';
  return `${quote}[REDACTED:${rule}]${quote}`;
}

/** 그대로 두지 않는 값의 자리. isKept 가 참인 값은 안쪽을 이어서 본다. */
export function assignedRanges(text: string, isKept: (found: AssignedValue) => boolean): MaskedRange[] {
  const ranges: MaskedRange[] = [];
  /** 채움 글자로 바꾼 글과, 그중 가린 자리만 바꾼 글. 값인지는 뒤쪽 글로 본다. */
  let current = text;
  let shown = text;
  for (const [rule, names] of NAMED_VALUES) {
    let next = '';
    let nextShown = '';
    let done = 0;
    names.lastIndex = 0;
    for (let found = names.exec(current); found; found = names.exec(current)) {
      const [head, name = '', separator = '', value = ''] = found;
      const start = found.index + head.length - value.length;
      const end = found.index + head.length;
      const isPlain = FILLED.test(value) || isKept({ index: found.index, name, separator, value: shown.slice(start, end), rule });
      if (isPlain && !/^["']/.test(value)) {
        names.lastIndex = start;
        continue;
      }
      next += current.slice(done, start) + FILL.repeat(end - start);
      nextShown += shown.slice(done, start) + (isPlain ? shown.slice(start, end) : FILL.repeat(end - start));
      done = end;
      if (isPlain) continue;
      // `token==값` 의 둘째 기호는 값이 아니라 구분이다.
      const from = start + (/^[=>]{1,2}(?=.)/.exec(value)?.[0].length ?? 0);
      ranges.push({ start: from, end, masked: render(text.slice(from, end), rule), rule });
    }
    current = next + current.slice(done);
    shown = nextShown + shown.slice(done);
  }
  return ranges;
}

/** 겹치는 자리를 하나로 묶어 글을 만든다. 같은 자리에서 시작하면 먼저 받은 쪽의 표기를 쓴다. */
export function applyRanges(text: string, ranges: MaskedRange[], onMask: (rule: RedactionRule) => void): string {
  let result = '';
  let done = 0;
  for (const range of [...ranges].sort((left, right) => left.start - right.start)) {
    if (range.start >= done) {
      result += text.slice(done, range.start) + range.masked;
      onMask(range.rule);
    }
    done = Math.max(done, range.end);
  }
  return result + text.slice(done);
}
