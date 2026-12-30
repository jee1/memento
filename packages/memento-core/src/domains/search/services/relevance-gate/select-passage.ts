/**
 * 판정기에 넘길 구간 고르기. #2003
 */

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

interface TermHits {
  length: number;
  at: number[];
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
 * 거슬러 볼 때 U+0345 는 뺀다. 대소문자 무시에서는 ι 가 그 짝이라 `\p{M}` 에 맞아, ι 가 든 글에서 글 앞까지 거슬러 간다.
 */
function findHits(text: string, term: string): TermHits {
  const at: number[] = [];
  // eslint-disable-next-line security/detect-non-literal-regexp -- preprocessQuery 가 글자, 숫자, 결합 문자만 남긴다(정규식 문법 글자 없음)
  for (const match of text.matchAll(new RegExp(`(?<![\\p{L}\\p{N}])(?:(?<!\\p{M})|(?<=\\u20E3)|(?=[\\p{L}\\p{N}])(?<![\\p{L}\\p{N}]${WALKED_MARK}+))${term}`, 'giu'))) {
    at.push(match.index);
    if (at.length === MAX_HITS_PER_TERM) break;
  }
  return { length: term.length, at };
}

/**
 * `maxChars` 안에서 넘길 글을 고른다. 앞부분이 기본이다(기준값을 맞춘 입력이다).
 * 뒤에 질의 낱말이 더 겹치는 곳이 있으면 앞 절반과 그 구간을 함께 넘긴다. 문서 안에서 드문 낱말일수록 무겁게 본다.
 */
export function selectPassage(query: string, doc: string, maxChars: number): string {
  const text = toNfc(doc);
  const head = dropLoneSurrogates(text.slice(0, maxChars));
  const headEnd = Math.floor(maxChars / 2);
  const size = maxChars - headEnd - GAP.length;
  if (text.length <= maxChars || size <= 0) return head;

  const words = preprocessQuery(toNfc(query)).split(' ')
    .map(w => (stripParticle(w) ?? w).toLowerCase().match(TERM_HEAD)![0]);
  const hits = [...new Set(words)]
    .filter(term => term.length >= 2)
    .slice(0, MAX_TERMS)
    .map(term => findHits(text, term));
  // [0, end) 와 [start, start + width) 가 담는 낱말의 무게
  const score = (end: number, start: number, width: number): number => hits.reduce(
    (sum, { length, at }) => at.some(p => p + length <= end || (p >= start && p + length <= start + width))
      ? sum + 1 / at.length
      : sum,
    0,
  );

  let best: number | undefined;
  let bestScore = score(maxChars, 0, 0);
  // 드문 낱말부터 본다. 동점이면 먼저 본 창이라 그 낱말 뒤의 글이 함께 간다
  for (const { length, at } of [...hits].sort((a, b) => a.at.length - b.at.length)) {
    for (const position of at) {
      for (const from of [position - Math.floor(size / 4), position + length - size]) {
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
