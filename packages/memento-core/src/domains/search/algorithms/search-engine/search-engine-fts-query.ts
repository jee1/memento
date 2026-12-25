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

// 검색어 하나에서 살펴보는 토막 수. 낱말 검색은 8개, 구간 고르기는 32개만 쓴다.
const MAX_FRAGMENT_SCAN = 256;
// 토막 거르기 전용. 떼고 남는 글자가 1자라 stripParticle 이 손대지 않는 겹친 조사를 더한다.
// 「이란」은 나라 이름이기도 해 토막으로 남긴다(「對이란 제재」).
const ATTACHED_PARTICLES = new Set<string>([...KOREAN_ATTACHED_PARTICLES.filter(p => p !== '이란'), '에도', '로의', '로는', '로도', '와의', '과의', '만의', '에만', '로만', '와도', '과도', '만은', '만을', '만이']);

// 색인(unicode61)은 낱말을 결합 문자와 SQLite 글자 표에 없던 글자에서 끊고, 끊긴 조각은 순서를 맞추는 구(phrase)가 된다.
// 조각이 많을수록 MATCH 가 느려 낱말 하나는 앞 8조각까지만 쓴다. 흡수되는 결합 문자까지 끊는 글자로 넉넉히 세므로
// 흡수되는 것과 끊는 것이 번갈아 오면 덜 센다. 그래서 끊는 글자가 든 낱말은 길이도 자른다(#2165).
const SPLITTER = /[\p{M}\u19B0-\u19C0\u19C8\u19C9\u1CF2\u1CF3]/u;
const SPLIT_HEAD = /^.{0,64}/u;
const OVER_PIECES = /^([\p{M}\u19B0-\u19C0\u19C8\u19C9\u1CF2\u1CF3]*(?:[^\p{M}\u19B0-\u19C0\u19C8\u19C9\u1CF2\u1CF3]+[\p{M}\u19B0-\u19C0\u19C8\u19C9\u1CF2\u1CF3]+){7}[^\p{M}\u19B0-\u19C0\u19C8\u19C9\u1CF2\u1CF3]+)(?=[\p{M}\u19B0-\u19C0\u19C8\u19C9\u1CF2\u1CF3]+[^\p{M}\u19B0-\u19C0\u19C8\u19C9\u1CF2\u1CF3])/u;

/**
 * 섞인 낱말에서 검색어로 더할 토막. 2자 이상이고 `scan` 개까지만 살펴본다.
 * 조사만인 것(「東京에서는」의 「에서는」, 겹친 「에서의」)과 조사를 떼면 FTS5 연산자가 되는 것(「日OR를本」의 「OR를」)은 뺀다.
 */
function scriptFragments(word: string, scan = MAX_FRAGMENT_SCAN): { fragments: string[]; scanned: number } {
  const fragments: string[] = [];
  let scanned = 0;
  if (!MIXED_SCRIPT_WORD.test(word)) return { fragments, scanned };
  for (const [f] of word.matchAll(SCRIPT_FRAGMENT)) {
    if (scanned === scan) break;
    scanned++;
    if (f === word || f.replace(/\p{M}/gu, '').length < 2) continue;
    const stem = stripParticle(f) ?? f;
    if (ATTACHED_PARTICLES.has(f) || ATTACHED_PARTICLES.has(stem) || /^(?:AND|OR|NOT)$/.test(stem)) continue;
    fragments.push(f);
  }
  return { fragments, scanned };
}

/**
 * 상한 순서: rank 0 낱말을 원래 순서대로 앞에, rank 1, rank 2 낱말을 뒤쪽에 놓고 앞에서 limit 개.
 * rankOf 는 낱말마다 많아야 한 번 부르고, rank 0 낱말이 limit 개가 되면 남은 낱말은 보지 않는다.
 */
export function orderForCap(words: string[], limit: number, rankOf: (word: string) => 0 | 1 | 2): string[] {
  const front: string[] = [];
  const middle: string[] = [];
  const back: string[] = [];
  for (const word of words) {
    if (front.length >= limit) return front;
    const rank = rankOf(word);
    if (rank === 0) {
      front.push(word);
    } else if (rank === 1) {
      if (middle.length < limit) middle.push(word);
    } else {
      if (back.length < limit) back.push(word);
    }
  }
  return front.concat(middle, back).slice(0, limit);
}

// 토막이 검색어(kept)에 남지 않은 낱말은 뜻을 그 낱말만 들고 있어 뒤로 밀지 않는다.
function capRank(word: string, kept: Set<string>): 0 | 1 | 2 {
  if (!MIXED_SCRIPT_WORD.test(word)) return 0;
  if (scriptFragments(word).fragments.some(f => /\p{L}/u.test(f) && kept.has(f.toLowerCase()))) return 2;
  return 1;
}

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

  // 상한에 걸리면 라틴/한글/숫자만인 낱말, 그 밖의 글자 낱말, 토막을 낸 섞인 낱말 순서로 남긴다.
  // 섞인 낱말의 뜻은 토막에 남고, 붙여 쓴 꼴은 첫머리가 같은 글에만 맞는다 (#2165)
  let capped = words.length > orThreshold ? words.slice(0, maxTokens) : words;
  if (words.length > maxTokens) {
    const kept = new Set(words.map(w => w.toLowerCase()));
    capped = orderForCap(words, maxTokens, w => capRank(w, kept));
  }
  const terms = new Set<string>();
  for (const word of capped) {
    for (const w of [word, stripParticle(word)]) {
      if (w === null) continue;
      const head = SPLITTER.test(w) ? (OVER_PIECES.exec(w)?.[1] ?? w).match(SPLIT_HEAD)![0] : w;
      // 색인은 데바나가리, 태국어 낱말을 결합 문자에서 끊는다. 결합 문자는 접두 길이에 넣지 않는다
      terms.add(head.replace(/\p{M}/gu, '').length >= minStem ? `${head}*` : head);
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
  if (MIXED_SCRIPT_WORD.test(processed)) {
    let budget = MAX_FRAGMENT_SCAN;
    const added = new Set<string>(processed.toLowerCase().split(' '));
    processed = processed.split(' ').map(word => {
      if (budget === 0) return word;
      const { fragments, scanned } = scriptFragments(word, budget);
      budget -= scanned;
      const fresh = fragments.filter(f => !added.has(f.toLowerCase()) && added.add(f.toLowerCase()));
      return fresh.length > 0 ? `${word} ${fresh.join(' ')}` : word;
    }).join(' ');
  }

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
