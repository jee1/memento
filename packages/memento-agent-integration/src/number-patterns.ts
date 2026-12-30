/**
 * 전화번호와 주민등록번호의 모양.
 *
 * 번호 안의 빈칸은 다른 규칙이 값의 끝으로 읽는다. 규칙을 돌리기 전에 빈칸을 JOINER 로 바꿔 번호를 한 덩이로 두고,
 * 번호의 모양은 빈칸과 JOINER 를 같게 본다. 빈칸의 종류마다 다른 JOINER 를 써서 원래 글로 되돌린다.
 */

import type { RedactionRule } from './types.js';

/** 글에는 쓰지 않는 코드 값(U+FDD0 부터 32개). 정규식의 `[]` 안에 넣는 글로 적는다. */
export const JOINER = String.raw`\uFDD0-\uFDEF`;
const FIRST_JOINER = 0xfdd0;
/** 정규식의 `\s` 가 받는 글자 */
const SPACES = ' \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
const GAP = String.raw`\s${JOINER}`;

function pattern(source: string): RegExp {
  // eslint-disable-next-line security/detect-non-literal-regexp -- 이 파일의 고정 상수 조각만 잇는다
  return new RegExp(source, 'g');
}

/** 숫자 값의 첫머리. 낱말, `-`, 소수점 뒤에서는 시작하지 않는다. 다른 번호를 끝맺은 마침표 뒤에서는 시작한다. */
const NUMBER_START = String.raw`(?:(?<![\w-]|\d\.)|(?<=\\[nrt]|\d{3}[${GAP}-]\d{4}\.|-[${GAP}]?\d{7}\.))`;
/** `order id`, `run id` 뒤의 숫자는 사람이 아니라 일의 번호다. */
export const NOT_AFTER_JOB_ID = String.raw`(?<!\b(?:order|run|build|job|invoice|ticket)\s?(?:id|no\.?|number)[\s:#=]{1,3})`;

export const RESIDENT_NUMBER = pattern(
  String.raw`${NOT_AFTER_JOB_ID}${NUMBER_START}\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])[${GAP}]?-[${GAP}]?[1-8]\d{6}(?![\w-])`,
);
export const PHONE_NUMBERS = [
  pattern(String.raw`${NOT_AFTER_JOB_ID}${NUMBER_START}(?:(?:\+?82[${GAP}.-]?)(?:\(0\))?0?1[016789]|01[016789])[${GAP}.-]\d{3,4}[${GAP}.-]\d{4}(?![\w-])`),
  pattern(String.raw`${NUMBER_START}(?:010|\+82[${GAP}]?10)\d{8}(?![\w-])`),
  pattern(String.raw`(?:(?<!\w)(?:\+\d{1,3}[${GAP}.-]?)?\d{3}|(?:(?<!\w)\+\d{1,3}[${GAP}.-]?)?\(\d{3}\))[${GAP}.-]\d{3}[${GAP}.-]\d{4}(?!\w)`),
];
/** 다른 규칙이 앞이나 뒤를 가져가고 남은 번호 */
export const PART_OF_NUMBER = pattern(String.raw`(?<![\d.()+-])[\d.()+-]*[${JOINER}][\d.()+${JOINER}-]*`);

/** 글에서 번호를 찾아 change 가 준 글로 바꾼다. */
export type ReplaceNumbers = (text: string, change: (number: string, rule: RedactionRule) => string) => string;

/**
 * 번호 안의 빈칸을 같은 길이의 JOINER 로 바꾼다. 빈칸이 든 번호가 없으면 받은 글 그대로다.
 * @param replaceMore 이 파일의 모양 말고도 함께 묶을 번호
 */
export function joinNumbers(text: string, replaceMore: ReplaceNumbers): string {
  const join = (number: string): string => number.replace(/\s/g, (space) => String.fromCharCode(FIRST_JOINER + SPACES.indexOf(space)));
  const own = text.replace(/[\uFDD0-\uFDEF]/g, '\uFFFD');
  const joined = replaceMore([RESIDENT_NUMBER, ...PHONE_NUMBERS].reduce((current, number) => current.replace(number, join), own), join);
  return joined === own ? text : joined;
}

/** joinNumbers 가 바꾼 빈칸을 되돌린다. */
export function splitNumbers(text: string): string {
  return text.replace(/[\uFDD0-\uFDEF]/g, (joiner) => SPACES.charAt(joiner.charCodeAt(0) - FIRST_JOINER));
}

const BETWEEN = String.raw`\)?\s{0,2}[\s().\-_/\u2010-\u2015\u2212\uff08\uff09\uff0d-\uff0f]{0,3}\s{0,2}`;
/** `02) 010-…` 처럼 휴대전화 앞에 붙은 목록 번호 */
const ITEM = String.raw`0\d{1,2}${BETWEEN}(?:01[016789]|070|050\d)${BETWEEN}\d{3,4}${BETWEEN}\d{4}(?!\d)`;
/** 0 이나 국가번호 뒤의 지역번호, 이동전화와 서비스 번호 */
const AREA = String.raw`(?:2|[3-6][1-5]|1[016789]|[3678]0|50\d)`;
/** 지역번호나 국가번호로 시작하는 전화번호와 주민등록번호. 구분 기호를 넓게 본다. */
const WHOLE_NUMBER = String.raw`(?<!\d)(?!${ITEM})(?:\(?(?:(?:\+|00)?82${BETWEEN}(?:\(?0\)${BETWEEN})?0?|0)${AREA}${BETWEEN}\d{3,4}${BETWEEN}\d{4}`
  + String.raw`|\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])${BETWEEN}[1-8]\d{6})(?!\d)`;

/**
 * 받은 자리가 번호의 가운데이면 그 번호의 끝을, 아니면 받은 자리를 주는 함수를 만든다.
 * 앞의 숫자를 번호의 일부로도 따로도 읽을 수 있으면 겹치는 번호를 하나로 묶어 가장 뒤의 끝을 준다.
 */
export function numberEnds(text: string): (at: number) => number {
  const plain = text.replace(/[\uff08\uff0b\uff10-\uff19]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0));
  const numbers: Array<{ start: number; end: number }> = [];
  const next = pattern(WHOLE_NUMBER);
  for (let found = next.exec(plain); found; found = next.exec(plain)) {
    const [start, end, last] = [found.index, found.index + found[0].length, numbers.at(-1)];
    if (last && start < last.end) last.end = Math.max(last.end, end);
    else numbers.push({ start, end });
    next.lastIndex = start + 1;
  }
  return (at) => {
    let [low, high] = [0, numbers.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (numbers[middle]!.end <= at) low = middle + 1;
      else high = middle;
    }
    const number = numbers[low];
    return number && number.start < at ? number.end : at;
  };
}

/** 나눠 적은 번호가 든 글인지 */
export const hasSeparatedNumber = (text: string): boolean =>
  /[\d\uff10-\uff19][\s().\-_/\u2010-\u2015\u2212\uff08\uff09\uff0d-\uff0f]{1,7}[\d\uff10-\uff19]/.test(text);
