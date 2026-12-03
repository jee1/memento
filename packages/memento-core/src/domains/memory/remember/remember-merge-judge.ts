/**
 * 자동 병합 판정을 사실 단위로 한다 (#1923).
 *
 * 병합은 옛 글 자리에 새 글을 쓴다. 옛 글의 사실이 새 글에 모두 남아 있을 때만 안전하다.
 * 벡터와 어휘 겹침은 같은 틀의 다른 사건을 가르지 못해서(2026-12-03 측정) 쓰지 않는다.
 * 사실 토큰은 숫자, 해시, 영문 식별자다. 낱말은 글자 종류마다 나누는 법이 다르다.
 */

export interface MergeJudgeThresholds {
  /** 옛 글의 사실 토큰 중 새 글에 있는 비율의 하한 */
  readonly factFloor: number;
  /** 옛 글의 낱말 중 새 글에 있는 비율의 하한 */
  readonly wordFloor: number;
}

export interface MergeJudgement {
  readonly accept: boolean;
  readonly factContainment: number;
  readonly wordContainment: number;
}

// 수는 부호와 단위까지 한 토큰이다. 값만 보면 30초와 30분, 50MB 와 50GB 를 같은 사실로 본다.
// 단위: 영문과 키릴은 한 글자에서 네 글자(뒤에 글자나 숫자가 이어지지 않을 때), 한글과 한자와 가타카나는 한 글자, %.
const NUMBER =
  /[-+]?\p{Nd}+(?:[.,:/-]\p{Nd}+)*(?:%|\p{Script=Latin}{1,4}(?![\p{L}\p{Nd}])|\p{Script=Cyrillic}{1,4}(?![\p{L}\p{Nd}])|\p{Script=Hangul}|\p{Script=Han}|\p{Script=Katakana})?/gu;
const HEX = /(?<![\p{L}\p{N}_])[0-9a-f]{7,40}(?![\p{L}\p{N}_])/gu;
const LATIN_TOKEN = /\p{Script=Latin}[\p{Script=Latin}\p{Nd}_.-]{2,}/gu;
const HANGUL_RUN = /\p{Script=Hangul}{2,}/gu;
const UNSPACED_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]{2,}/gu;
const OTHER_RUN = /(?:(?![\p{Script=Latin}\p{Script=Hangul}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}])\p{L}\p{M}*){2,}/gu;

const trimEdge = (token: string): string => token.replace(/[._-]+$/u, '');

function isIdentifierLike(token: string): boolean {
  return /[\p{Lu}\p{Nd}_-]/u.test(token);
}

/** 숫자, 날짜, 번호, 해시, 영문 식별자. 글자 종류와 상관없이 숫자와 해시는 같은 방식으로 뽑는다 */
export function extractFactTokens(text: string): Set<string> {
  const normalized = text.normalize('NFKC');
  const facts = new Set<string>();
  for (const m of normalized.matchAll(NUMBER)) facts.add(m[0].toLowerCase());
  for (const m of normalized.matchAll(HEX)) facts.add(m[0]);
  for (const m of normalized.matchAll(LATIN_TOKEN)) {
    const token = trimEdge(m[0]);
    if (token.length >= 3 && isIdentifierLike(token)) facts.add(token.toLowerCase());
  }
  return facts;
}

/**
 * 낱말 목록. 항목마다 같은 낱말로 치는 꼴이 하나 이상이다.
 * 영문은 소문자 낱말, 한글은 낱말과 끝 글자를 뗀 꼴(조사 흡수), 띄어쓰지 않는 글(한자, 가나, 태국어 등)은
 * 글자 두 개씩 이은 조각, 그 밖의 글(키릴, 그리스, 아랍 등)은 소문자 낱말이다.
 */
function extractWordForms(text: string): string[][] {
  const normalized = text.normalize('NFKC');
  const words: string[][] = [];
  for (const m of normalized.matchAll(LATIN_TOKEN)) {
    const token = trimEdge(m[0]);
    if (token.length >= 3) words.push([token.toLowerCase()]);
  }
  for (const m of normalized.matchAll(HANGUL_RUN)) {
    words.push(m[0].length > 2 ? [m[0], m[0].slice(0, -1)] : [m[0]]);
  }
  for (const m of normalized.matchAll(UNSPACED_RUN)) {
    const chars = [...m[0]];
    for (let i = 0; i + 1 < chars.length; i++) words.push([`${chars[i]}${chars[i + 1]}`]);
  }
  for (const m of normalized.matchAll(OTHER_RUN)) words.push([m[0].toLowerCase()]);
  return words;
}

export function extractWords(text: string): Set<string> {
  return new Set(extractWordForms(text).flat());
}

/** 새 글 쪽에서 옛 글의 사실을 찾을 때는 영문 낱말 전부를 본다. 대소문자만 다른 글이 거절되지 않게 한다 */
function extractFactCandidates(text: string): Set<string> {
  const candidates = extractFactTokens(text);
  for (const m of text.normalize('NFKC').matchAll(LATIN_TOKEN)) {
    const token = trimEdge(m[0]);
    if (token.length >= 3) candidates.add(token.toLowerCase());
  }
  return candidates;
}

function containment(oldSet: ReadonlySet<string>, newSet: ReadonlySet<string>): number {
  if (oldSet.size === 0) return 1;
  let kept = 0;
  for (const item of oldSet) if (newSet.has(item)) kept += 1;
  return kept / oldSet.size;
}

function wordContainment(oldWords: readonly string[][], newForms: ReadonlySet<string>): number {
  if (oldWords.length === 0) return 1;
  let kept = 0;
  for (const forms of oldWords) if (forms.some((f) => newForms.has(f))) kept += 1;
  return kept / oldWords.length;
}

/**
 * 새 글 하나를 여러 옛 글과 견주는 판정기. 새 글에서 뽑는 집합은 한 번만 만든다.
 * 옛 글(oldText)을 새 글로 덮어도 되는지 정한다. LLM 을 부르지 않는다.
 */
export function createMergeJudge(newText: string, thresholds: MergeJudgeThresholds): (oldText: string) => MergeJudgement {
  const newFacts = extractFactCandidates(newText);
  const newForms = extractWords(newText);
  return (oldText: string): MergeJudgement => {
    const oldFacts = extractFactTokens(oldText);
    const oldWords = extractWordForms(oldText);
    const factContainment = containment(oldFacts, newFacts);
    const words = wordContainment(oldWords, newForms);
    // 옛 글에서 사실도 낱말도 못 뽑으면 비교할 것이 없다. 비어 있다는 이유로 덮어쓰지 않는다
    const comparable = oldFacts.size + oldWords.length > 0;
    return {
      accept: comparable && factContainment >= thresholds.factFloor && words >= thresholds.wordFloor,
      factContainment,
      wordContainment: words,
    };
  };
}

export function judgeMerge(oldText: string, newText: string, thresholds: MergeJudgeThresholds): MergeJudgement {
  return createMergeJudge(newText, thresholds)(oldText);
}
