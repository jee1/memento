/**
 * 판정기에 넘길 구간 고르기. #2003
 */

import { preprocessQuery, stripParticle } from '../../algorithms/search-engine/search-engine-fts-query.js';
import { toNfc } from '../../../../shared/utils/unicode-nfc.js';

/** 구간 고르는 규칙을 바꾸면 값을 올린다. 거부 게이트 sweep 의 점수 캐시가 이 값으로 낡음을 안다. */
export const PASSAGE_RULE = 'query-window-v1';

/**
 * 질의 낱말이 가장 많이 겹치는 구간을 `maxChars` 안에서 고른다. 문서 안에서 드문 낱말일수록 무겁게 본다.
 * 앞부분보다 낫지 않으면 앞부분이다(기준값을 맞춘 입력이 앞부분이다).
 */
export function selectPassage(query: string, doc: string, maxChars: number): string {
  const text = toNfc(doc);
  const words = preprocessQuery(toNfc(query)).split(' ').map(w => (stripParticle(w) ?? w).toLowerCase());
  const terms = [...new Set(words)].filter(term => term.length >= 2);
  if (text.length <= maxChars || terms.length === 0) return text.slice(0, maxChars);

  // FTS 접두 일치와 같게 낱말 첫머리에서만 찾는다.
  const hits = terms.map(term => ({
    length: term.length,
    // eslint-disable-next-line security/detect-non-literal-regexp -- preprocessQuery 가 한글, 영문, 숫자만 남긴다
    at: Array.from(text.matchAll(new RegExp(`(?<![\\p{L}\\p{N}])${term}`, 'giu')), m => m.index),
  }));
  const score = (start: number): number => hits.reduce(
    (sum, { length, at }) => at.some(p => p >= start && p + length <= start + maxChars) ? sum + 1 / at.length : sum,
    0,
  );

  const lead = Math.floor(maxChars / 4);
  const last = text.length - maxChars;
  let best = 0;
  let bestScore = score(0);
  const tried = new Set<number>();
  // 드문 낱말의 위치부터 창을 잡는다. 동점이면 먼저 잡은 창이라 그 낱말 뒤의 글이 함께 간다.
  for (const position of [...hits].sort((a, b) => a.at.length - b.at.length).flatMap(h => h.at)) {
    const start = Math.max(0, Math.min(position - lead, last));
    // 흔한 낱말이 긴 글에 수천 번 나와도 겹치는 창을 다시 채점하지 않는다
    const slot = start === last ? -1 : Math.floor(start / 16);
    if (tried.has(slot)) continue;
    tried.add(slot);
    const value = score(start);
    if (value > bestScore) {
      best = start;
      bestScore = value;
    }
  }
  return text.slice(best, best + maxChars);
}
