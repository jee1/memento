/**
 * FTS5 쿼리 빌드·전처리
 */

import { mcpLogger } from '../../../../shared/utils/mcp-logger.js';
import { HYBRID_SEARCH } from '../../../../shared/config/constants.js';
import { getStopWords, KOREAN_ATTACHED_PARTICLES } from '../../../../shared/utils/stopwords.js';

const MIN_STEM_AFTER_STRIP = 2;

// 섞인 낱말 판정: 라틴, 한글, Common, Inherited 밖의 글자(\p{L})가 하나라도 있으면 후보 (#2165).
const MIXED_SCRIPT_WORD = /(?![\p{Script=Latin}\p{Script=Hangul}\p{Script=Common}\p{Script=Inherited}])\p{L}/u;
// 섞인 낱말에서 뽑는 토막: 라틴, 한글 글자나 숫자가 이어진 덩어리. 결합 문자는 글자 뒤에만 붙는다.
const SCRIPT_FRAGMENT = /(?:[\p{Script=Latin}\p{Script=Hangul}\p{N}]\p{M}*)+/gu;

// 색인이 unicode61 이라 「객체를*」은 「객체」와 안 맞는다. 조사를 뗀 꼴을 함께 OR 한다 (#1821).
export function stripParticle(word: string): string | null {
  if (!/[가-힣]$/.test(word)) return null;
  for (const p of KOREAN_ATTACHED_PARTICLES) {
    if (word.endsWith(p) && word.length - p.length >= MIN_STEM_AFTER_STRIP) {
      return word.slice(0, -p.length);
    }
  }
  return null;
}

export function buildFTSQuery(query: string): string {
  mcpLogger.logServer('debug', '원본 쿼리', { query });

  const preprocessedQuery = preprocessQuery(query);
  mcpLogger.logServer('debug', '전처리 후 쿼리', { preprocessedQuery });

  if (preprocessedQuery.length === 0) {
    mcpLogger.logServer('debug', '빈 쿼리, 모든 문서 검색');
    return '""';
  }

  const words = preprocessedQuery.split(' ').filter(w => w.length > 0);
  const orThreshold = HYBRID_SEARCH.FTS_OR_ABOVE_TOKEN_COUNT;
  const maxTokens = HYBRID_SEARCH.FTS_MAX_TOKENS_FOR_OR;
  const minStem = HYBRID_SEARCH.FTS_MIN_PREFIX_STEM_LENGTH;

  const capped =
    words.length > orThreshold ? words.slice(0, maxTokens) : words;
  const terms = new Set<string>();
  for (const word of capped) {
    for (const w of [word, stripParticle(word)]) {
      // 색인은 데바나가리, 태국어 낱말을 결합 문자에서 끊는다. 결합 문자는 접두 길이에 넣지 않는다
      if (w !== null) terms.add(w.replace(/\p{M}/gu, '').length >= minStem ? `${w}*` : w);
    }
  }
  const ftsQueryString = [...terms].join(' OR ');

  const safeQuery = makeFTSSafe(ftsQueryString);
  mcpLogger.logServer('debug', 'FTS5 안전 쿼리', { safeQuery });

  if (safeQuery.length === 0) {
    mcpLogger.logServer('debug', '안전 쿼리 빈 문자열, 모든 문서 검색');
    return '""';
  }

  return safeQuery;
}

export function preprocessQuery(query: string): string {
  let processed = query.trim().replace(/\s+/g, ' ');

  // 색인(unicode61)은 모든 언어의 글자를 담는다. 검색어도 글자, 숫자, 결합 문자를 남긴다(#2165).
  // 한글 낱자(ㅋㅋ, ㅠㅠ)는 낱말이 아니라 OR 검색어 자리만 차지해 뺀다.
  processed = processed.replace(/[^\p{L}\p{N}\p{M}\s]|[\u3130-\u318F]/gu, ' ');
  // 글자에 붙지 않은 결합 문자(이모지 변형 선택자 등)는 검색어가 되지 않는다.
  processed = processed.replace(/(?<![\p{L}\p{M}])\p{M}+/gu, ' ');

  processed = processed.replace(/\s+/g, ' ');

  // 색인과 검색이 낱말 첫머리만 맞춰 붙여 쓴 영문을 못 찾는다. 섞인 낱말의 라틴/한글/숫자
  // 토막을 낱말 뒤에 함께 넣는다. 불용어 거르기 앞에서 해 토막도 걸러진다(#2165).
  processed = processed
    .split(' ')
    .map(word => {
      if (!MIXED_SCRIPT_WORD.test(word)) return word;
      const fragments = [...word.matchAll(SCRIPT_FRAGMENT)]
        .map(m => m[0])
        .filter(f => f.replace(/\p{M}/gu, '').length >= 2 && f !== word);
      return fragments.length > 0 ? `${word} ${fragments.join(' ')}` : word;
    })
    .join(' ');

  const stopWords = getStopWords();
  const words = processed.split(' ').filter(word =>
    word.length > 0 && !stopWords.has(word.toLowerCase())
  );

  return words.join(' ');
}

export function makeFTSSafe(query: string): string {
  return query
    .replace(/"/g, '""')
    .replace(/'/g, "''")
    .replace(/[[\]{}()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
