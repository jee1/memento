/**
 * FTS5 쿼리 빌드·전처리
 */

import { mcpLogger } from '../../../../shared/utils/mcp-logger.js';
import { HYBRID_SEARCH } from '../../../../shared/config/constants.js';
import { getStopWords, KOREAN_ATTACHED_PARTICLES } from '../../../../shared/utils/stopwords.js';
import { toNfc, toNfd } from '../../../../shared/utils/unicode-nfc.js';

const MIN_STEM_AFTER_STRIP = 2;

// 색인이 unicode61 이라 「객체를*」은 「객체」와 안 맞는다. 조사를 뗀 꼴을 함께 OR 한다 (#1821).
function stripParticle(word: string): string | null {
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
      if (w !== null) terms.add(w.length >= minStem ? `${w}*` : w);
    }
  }
  // 입력을 NFC 로 맞추기 전에 NFD 로 저장된 한글은 자모 토큰으로 색인됐다. 그 행도 찾도록 NFD 꼴을 뒤에 함께 OR 한다.
  // shortcut: 받침 없는 끝 음절의 NFD 접두는 받침만 다른 NFD 토큰과도 맞는다(나무* 가 NFD 행의 나물, 나묵). NFD 행(옛 행, 받은 그대로 두는 tags)이 있는 DB 에서만 생기고, 그 행의 relevance 는 0 에 가깝다(ftsRankExpression). 옛 NFD 행을 NFC 로 고쳐 쓰고 tags 같은 받은 그대로 두는 값도 NFC 로 바꾼 뒤에 지운다
  const decomposed = [...terms].map((term) => toNfd(term)).filter((term) => !terms.has(term));
  const ftsQueryString = [...terms, ...decomposed].join(' OR ');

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

  processed = processed.replace(/[^a-zA-Z0-9가-힣\s]/g, ' ');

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

/**
 * buildFTSQuery 결과에서 NFC 항만 남긴 질의. NFD 꼴 항이 없으면 null. NFD 항으로만 맞은 옛 NFD 행을
 * NFC 항으로 맞은 행 뒤로 보내는 데 쓴다(`ftsRankExpression`). 호환 한자 항은 toNfc 가 그대로 두므로 NFC 항이다.
 */
export function nfcOnlyFtsQuery(ftsQuery: string): string | null {
  const terms = ftsQuery.split(' OR ');
  const nfcTerms = terms.filter((term) => toNfc(term) === term);
  return nfcTerms.length > 0 && nfcTerms.length < terms.length ? nfcTerms.join(' OR ') : null;
}
