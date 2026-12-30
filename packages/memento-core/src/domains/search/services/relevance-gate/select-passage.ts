/**
 * 판정기에 넘길 구간 고르기. #2003
 */

import type { MaskedSpan } from '@memento/agent-integration';
import { preprocessQuery, stripParticle } from '../../algorithms/search-engine/search-engine-fts-query.js';
import { toNfc } from '../../../../shared/utils/unicode-nfc.js';

/** 구간 고르는 규칙을 바꾸면 값을 올린다. 거부 게이트 sweep 의 점수 캐시가 이 값으로 낡음을 안다. */
export const PASSAGE_RULE = 'query-window-v2';

const GAP = ' … ';
// 채점은 검색 중에 동기로 돈다. 긴 기억이나 긴 발화에도 일이 늘지 않게 묶는다
const MAX_TERMS = 32;
const MAX_HITS_PER_TERM = 20;
// 낱말 길이에 상한을 둔다. 접두 일치라 앞부분만으로 같은 자리를 찾는다. 코드 포인트로 세어 대리쌍을 자르지 않는다
const TERM_HEAD = /^.{0,64}/u;
/** 질의에서 가린 값이 이보다 짧으면 본문의 날짜나 건수와 겹쳐, 본문에서 같은 글을 찾아 가리지 않는다 */
const MIN_COPY = 6;

/** 표식으로 바꿔 보낼 자리. NFC 로 맞춘 글에서 센다 */
export interface MaskedPlaces {
  query: readonly MaskedSpan[];
  doc: readonly MaskedSpan[];
}

interface Range {
  start: number;
  end: number;
}

/** 원래 글의 [start, end) 를 표식으로 바꿨고, 표식은 가린 글의 sent 자리에 있다 */
interface Masked extends Range {
  sent: Range;
}

/** UTF-16 단위로 자르면 경계의 이모지가 반쪽이 된다. 짝 없는 반쪽은 버린다 */
export function dropLoneSurrogates(text: string): string {
  return text.replace(/\p{Surrogate}/gu, '');
}

/**
 * findHits 가 거슬러 보며 지나가는 결합 문자 하나. 대소문자 무시에서도 글자에 맞지 않아야 한다.
 * @public 시험이 이 조건을 확인한다
 */
export const WALKED_MARK = '(?:(?!\\u0345)\\p{M})';

/**
 * FTS 접두 일치와 같게 낱말 첫머리에서만 찾는다. 이모지의 변형 선택자와 키캡(U+20E3) 뒤는 낱말 첫머리다.
 * 결합 문자 뒤의 글자, 숫자에서만 결합 문자를 거슬러 본다. 그 밖의 자리는 앞 글자 하나로 가르고, 결합 문자 자리에서는 거슬러 보지 않는다.
 * 가린 자리에 걸친 낱말은 표식의 자리로 준다. onlyMasked 면 그런 낱말만 찾는다.
 * 거슬러 볼 때 U+0345 는 뺀다. 대소문자 무시에서는 ι 가 그 짝이라 `\p{M}` 에 맞아, ι 가 든 글에서 글 앞까지 거슬러 간다.
 */
function findHits(text: string, term: string, masked: readonly Masked[], onlyMasked: boolean): Range[] {
  const hits: Range[] = [];
  let next = 0;
  // eslint-disable-next-line security/detect-non-literal-regexp -- preprocessQuery 가 글자, 숫자, 결합 문자만 남긴다(정규식 문법 글자 없음)
  for (const match of text.matchAll(new RegExp(`(?<![\\p{L}\\p{N}])(?:(?<!\\p{M})|(?<=\\u20E3)|(?=[\\p{L}\\p{N}])(?<![\\p{L}\\p{N}]${WALKED_MARK}+))${term}`, 'giu'))) {
    while (next < masked.length && masked[next]!.end <= match.index) next += 1;
    const over = masked[next];
    if (over && over.start < match.index + term.length) {
      hits.push(over.sent);
    } else if (!onlyMasked) {
      const before = masked[next - 1];
      const start = match.index + (before ? before.sent.end - before.end : 0);
      hits.push({ start, end: start + term.length });
    }
    if (hits.length === MAX_HITS_PER_TERM) break;
  }
  return hits;
}

const isWordChar = (char: string): boolean => /[A-Za-z0-9]/.test(char);

/** 질의에서 가린 값이 본문에 그대로 적힌 자리를 본문의 가릴 자리에 더한다. */
function withCopies(query: string, text: string, { query: values, doc }: MaskedPlaces): MaskedSpan[] {
  const spans = [...doc];
  const asked = values.map(({ start, end, marker }) => [query.slice(start, end), marker] as const);
  // 값 뒤의 문장 부호는 본문에 없기도 하다. 적힌 그대로인 값의 표식이 앞선다
  const markers = new Map([...asked.map(([value, marker]) => [value.replace(/[^\p{L}\p{N}]{1,8}$/u, ''), marker] as const), ...asked]);
  for (const [value, marker] of markers) {
    if (value.length < MIN_COPY) continue;
    for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + value.length)) {
      const after = at + value.length;
      if (!isWordChar(text.charAt(at - 1)) && !isWordChar(text.charAt(after))) spans.push({ start: at, end: after, marker });
    }
  }
  return spans.sort((one, other) => one.start - other.start || other.end - one.end);
}

function termsOf(query: string): string[] {
  return preprocessQuery(query).split(' ')
    .map(w => (stripParticle(w) ?? w).toLowerCase().match(TERM_HEAD)![0])
    .filter(term => term.length >= 2);
}

/** spans 를 표식으로 바꾼 글과 바꾼 자리. spans 는 자리의 순서로 온다 */
function mask(text: string, spans: readonly MaskedSpan[]): { sent: string; masked: Masked[] } {
  const masked: Masked[] = [];
  let sent = '';
  let at = 0;
  for (const { start, end, marker } of spans) {
    if (end <= at) continue;
    sent += text.slice(at, start);
    masked.push({ start: Math.max(at, start), end, sent: { start: sent.length, end: sent.length + marker.length } });
    sent += marker;
    at = end;
  }
  return { sent: sent + text.slice(at), masked };
}

/**
 * `maxChars` 안에서 넘길 글을 고른다. 앞부분이 기본이다(기준값을 맞춘 입력이다).
 * 뒤에 질의 낱말이 더 겹치는 곳이 있으면 앞 절반과 그 구간을 함께 넘긴다. 문서 안에서 드문 낱말일수록 무겁게 본다.
 * 낱말은 가리기 전의 글에서 찾고, 구간은 가린 글의 자리로 정한다. 값의 길이가 고른 자리에 드러나지 않는다.
 * 질의에서 가려지는 낱말은 본문에서도 가려지는 자리에서만 찾는다.
 */
export function selectPassage(
  query: string,
  doc: string,
  maxChars: number,
  places: MaskedPlaces = { query: [], doc: [] },
): string {
  const original = toNfc(doc);
  const asked = toNfc(query);
  const { sent: text, masked } = mask(original, withCopies(asked, original, places));
  const head = dropLoneSurrogates(text.slice(0, maxChars));
  const headEnd = Math.floor(maxChars / 2);
  const size = maxChars - headEnd - GAP.length;
  if (text.length <= maxChars || size <= 0) return head;

  const open = new Set(termsOf(mask(asked, places.query.map(span => ({ ...span, marker: ' ' }))).sent));
  const hits = [...new Set(termsOf(asked))]
    .slice(0, MAX_TERMS)
    .map(term => findHits(original, term, masked, !open.has(term)));
  // [0, end) 와 [from, from + width) 가 담는 낱말의 무게
  const score = (end: number, from: number, width: number): number => hits.reduce(
    (sum, at) => at.some(hit => hit.end <= end || (hit.start >= from && hit.end <= from + width))
      ? sum + 1 / at.length
      : sum,
    0,
  );

  let best: number | undefined;
  let bestScore = score(maxChars, 0, 0);
  // 드문 낱말부터 본다. 동점이면 먼저 본 창이라 그 낱말 뒤의 글이 함께 간다
  for (const at of [...hits].sort((a, b) => a.length - b.length)) {
    for (const hit of at) {
      for (const from of [hit.start - Math.floor(size / 4), hit.end - size]) {
        const start = Math.max(headEnd, Math.min(from, text.length - size));
        const value = score(headEnd, start, size);
        if (value > bestScore) {
          best = start;
          bestScore = value;
        }
      }
    }
  }
  return best === undefined ? head : dropLoneSurrogates(text.slice(0, headEnd) + GAP + text.slice(best, best + size));
}
