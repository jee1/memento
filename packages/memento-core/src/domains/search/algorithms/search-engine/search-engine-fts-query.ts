/**
 * FTS5 쿼리 빌드·전처리
 */

import { mcpLogger } from '../../../../shared/utils/mcp-logger.js';
import { HYBRID_SEARCH } from '../../../../shared/config/constants.js';
import { getStopWords, KOREAN_ATTACHED_PARTICLES } from '../../../../shared/utils/stopwords.js';

const MIN_STEM_AFTER_STRIP = 2;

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
