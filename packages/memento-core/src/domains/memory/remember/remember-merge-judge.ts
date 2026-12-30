/**
 * 자동 병합 판정을 사실 단위로 한다 (#1923).
 *
 * 병합은 옛 글 자리에 새 글을 쓴다. 옛 글의 사실이 새 글에 모두 남아 있을 때만 안전하다.
 * 벡터와 어휘 겹침은 같은 틀의 다른 사건을 가르지 못해서(2026-12-03 측정) 쓰지 않는다.
 * 사실 토큰은 숫자, 한자어 수사, 해시, 영문 식별자다. 낱말은 글자 종류마다 나누는 법이 다르다.
 * 수와 그 앞 항목 이름의 짝이 서로 바뀐 글도 덮지 않는다(#1928).
 */

import { normalizeText } from '../../../shared/utils/unicode-nfc.js';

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
  /** 옛 글의 수와 항목 이름이 새 글에서 서로 다른 짝에 붙어 거절했는지(#1928). 이때 두 포함 비율은 1 일 수 있다 */
  readonly swappedBinding: boolean;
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

const trimEdge = (token: string): string => token.replace(/(?<![._-])[._-]+$/u, '');

// 한자어 수사(#1928). 「삼일」을 「3일」로 본다. 한 글자 수사는 삼, 육, 칠, 팔만 받는다.
// 일, 이, 사, 오, 구, 십, 백, 천 한 글자는 「일일(매일), 이번, 사건, 구분, 십분, 천장」 같은 낱말과 겹친다(653쌍 말뭉치 19개 모두 오탐).
// 단위 뒤에 조사 말고 다른 한글이 붙으면(「백명석」) 수사로 보지 않는다.
const SINO_DIGIT: Readonly<Record<string, number>> = { 일: 1, 이: 2, 삼: 3, 사: 4, 오: 5, 육: 6, 칠: 7, 팔: 8, 구: 9 };
const SINO_UNIT: Readonly<Record<string, number>> = { 십: 10, 백: 100, 천: 1000 };
const SINO_SINGLE = new Set(['삼', '육', '칠', '팔']);
const SINO_NUMERAL =
  /(?<!\p{Script=Hangul})([일이삼사오육칠팔구십백천]{1,6})(개월|시간|일|시|분|초|주|년|월|개|명|번|회|건|층|차|배|장|권|대|살)(?=(?:간|째|씩|동안|에서|에게|에|은|는|이|가|을|를|의|도|만|마다|부터|까지|으로|로|과|와|쯤|정도|안|내|이상|이하|가량|넘게|짜리|이다|이고|이며|뒤|후|전){0,2}(?!\p{Script=Hangul}))/gu;

function sinoValue(digits: string): number | null {
  let total = 0;
  let pending = 0;
  let lastUnit = Infinity;
  for (const ch of digits) {
    const digit = SINO_DIGIT[ch];
    if (digit !== undefined) {
      if (pending) return null;
      pending = digit;
    } else {
      const unit = SINO_UNIT[ch]!;
      // 「십십」, 「백천」처럼 자리가 작아지지 않으면 수사가 아니다
      if (unit >= lastUnit) return null;
      lastUnit = unit;
      total += (pending || 1) * unit;
      pending = 0;
    }
  }
  return total + pending;
}

/** 수사와 그 위치. 단위는 숫자 쪽(NUMBER)처럼 첫 글자만 남긴다(「육개월」과 「6개월」은 둘 다 6개) */
function sinoNumerals(text: string): { at: number; end: number; token: string }[] {
  const out: { at: number; end: number; token: string }[] = [];
  for (const m of text.matchAll(SINO_NUMERAL)) {
    const digits = m[1]!;
    if (digits.length === 1 && !SINO_SINGLE.has(digits)) continue;
    const value = sinoValue(digits);
    if (value !== null) out.push({ at: m.index, end: m.index + m[0].length, token: `${value}${m[2]!.slice(0, 1)}` });
  }
  return out;
}

function isIdentifierLike(token: string): boolean {
  return /[\p{Lu}\p{Nd}_-]/u.test(token);
}

/** 숫자, 한자어 수사, 날짜, 번호, 해시, 영문 식별자. 글자 종류와 상관없이 숫자와 해시는 같은 방식으로 뽑는다 */
export function extractFactTokens(text: string): Set<string> {
  const normalized = normalizeText(text, 'NFKC');
  const facts = new Set<string>();
  for (const m of normalized.matchAll(NUMBER)) facts.add(m[0].toLowerCase());
  for (const n of sinoNumerals(normalized)) facts.add(n.token);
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
  const normalized = normalizeText(text, 'NFKC');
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
  for (const m of normalizeText(text, 'NFKC').matchAll(LATIN_TOKEN)) {
    const token = trimEdge(m[0]);
    if (token.length >= 3) candidates.add(token.toLowerCase());
  }
  return candidates;
}

/** 낱말 하나와 그 뒤에 이어진 수들. 낱말은 extractWordForms 처럼 끝 글자를 뗀 꼴도 함께 둔다 */
interface NumberBinding {
  readonly forms: readonly string[];
  readonly numbers: readonly string[];
}

// 짝의 항목 이름은 짧은 것(PR, A안, v1)도 받는다. 사실, 낱말 추출과 달리 길이 하한이 없다
const LATIN_HANGUL_WORD = /[\p{Script=Latin}\p{Script=Hangul}][\p{Script=Latin}\p{Script=Hangul}\p{Nd}_.-]*/gu;
// 띄어 쓰지 않는 글(한자, 가나, 태국어 등)의 글자. 문장 부호(「、」 등)도 Script_Extensions 에 들어 있어 글자와 결합 문자로 좁힌다
const UNSPACED_LETTER =
  '[[\\p{scx=Han}\\p{scx=Hiragana}\\p{scx=Katakana}\\p{scx=Thai}\\p{scx=Lao}\\p{scx=Khmer}\\p{scx=Myanmar}]&&[\\p{L}\\p{M}]]';
// 모든 언어의 항목 이름(#2168). 띄어 쓰지 않는 글은 글자 덩어리로, 그 밖의 글은 낱말로 받는다.
// Join_Control(ZWNJ, ZWJ)은 낱말을 끊지 않는다(페르시아어, 인도계 글)
// 100,000자가 넘는 덩어리는 항목 이름으로 볼 뜻이 없어 거기서 끊는다
const ANY_SCRIPT_WORD = new RegExp(
  `${UNSPACED_LETTER}{1,100000}|\\p{L}[[\\p{L}--${UNSPACED_LETTER}]\\p{M}\\p{Nd}_.\\p{Join_Control}\\-]{0,100000}`,
  'gv',
);
const STARTS_UNSPACED = new RegExp(`^${UNSPACED_LETTER}`, 'v');
const OTHER_SCRIPT = /(?![\p{Script=Latin}\p{Script=Hangul}])[\p{L}\p{M}\p{Join_Control}]/u;

// 낱말 전체가 일본어 조사거나 중국어 접속사면(workersを12 의 を) 항목 이름이 아니다. とり, かに 같은 이름은 남는다
const PARTICLES = new Set(['は', 'が', 'を', 'に', 'で', 'と', 'の', 'も', 'や', 'へ', 'から', 'まで', 'より', 'では', 'には', 'とは', 'でも', 'にも', 'へは', 'とも', '和', '与', '及', '或', '跟']);
// 낱말 앞뒤에 붙은 일본어 조사. か, り 한 글자는 조사로 치지 않는다(ゆか 와 ゆり 가 같은 꼴이 된다)
const EDGE_PARTICLES = /^(?:から|まで|より|[はがをにでとのもやへ]){1,3}(?!\p{Script=Hiragana})|(?:から|まで|より|[はがをにでとのもやへ]){1,3}$/gu;
// 수 바로 뒤의 한자, 가타카나 한 글자는 단위(台)일 수도 다음 이름의 첫 글자(线程의 线)일 수도 있다
const LEADING_UNIT = /^[\p{Script=Han}\p{Script=Katakana}]/u;

/** 낱말과, 끝에 붙은 조사를 뗀 꼴. 한글은 3글자 이상일 때 끝 글자를, 가나는 앞뒤의 조사를 뗀다 */
function wordForms(word: string): string[] {
  if (word.length > 2 && /^\p{Script=Hangul}+$/u.test(word)) return [word, word.slice(0, -1)];
  const stripped = word.replace(EDGE_PARTICLES, '');
  // 히라가나 한 글자만 남으면 다른 이름과 겹친다(ひと, ひも)
  return stripped === word || /^\p{Script=Hiragana}?$/u.test(stripped) ? [word] : [word, stripped];
}

interface BindingToken {
  readonly at: number;
  readonly end: number;
  /** 낱말이면 빈 글자 */
  readonly number: string;
  readonly forms: readonly string[];
}

function wordTokens(normalized: string, pattern: RegExp): BindingToken[] {
  const tokens: BindingToken[] = [];
  let spaced: { readonly end: number; readonly word: string } | undefined;
  for (const m of normalized.matchAll(pattern)) {
    let word = trimEdge(m[0]).toLowerCase();
    if (PARTICLES.has(word)) continue;
    const afterNumber = /\p{Nd}/u.test(normalized.charAt(m.index - 1));
    // 「12台、」의 台, 「12日和5日」의 日和 는 이름이 아니다
    const rest = afterNumber ? word.replace(LEADING_UNIT, '') : word;
    if (!rest || PARTICLES.has(rest)) continue;
    const end = m.index + m[0].length;
    if (!STARTS_UNSPACED.test(word)) spaced = { end, word };
    // 「workers设为」는 한 이름으로 본다. 设为 만 남으면 연결어가 항목처럼 보인다
    else if (spaced?.end === m.index) word = spaced.word + word;
    const forms = wordForms(word);
    // 「12台ワーカー」는 台ワーカー 와 ワーカー 를 함께 둔다. 한 글자만 남으면 두지 않는다
    if (afterNumber && rest.length > 1 && rest !== word) forms.push(...wordForms(rest));
    tokens.push({ at: m.index, end, number: '', forms });
  }
  return tokens;
}

function bindNumbers(numbers: readonly BindingToken[], words: readonly BindingToken[]): NumberBinding[] {
  const bindings: { forms: readonly string[]; numbers: string[] }[] = [];
  let wordEnd = -1;
  for (const token of [...numbers, ...words].sort((a, b) => a.at - b.at)) {
    if (!token.number) {
      bindings.push({ forms: token.forms, numbers: [] });
      wordEnd = token.end;
    } else if (token.at >= wordEnd) {
      // 낱말 안의 숫자(v1 의 1, us2 의 2)는 그 낱말의 짝이 아니다
      bindings.at(-1)?.numbers.push(token.number);
    }
  }
  return bindings.filter((binding) => binding.numbers.length > 0);
}

/**
 * 짝 목록 두 벌. 앞은 라틴, 한글 이름만 찾은 것이고 뒤는 모든 언어의 이름을 찾은 것이다.
 * 라틴 이름과 수 사이에 다른 언어의 말이 끼면(「workers 设为 12」) 앞쪽만 workers 를 이름으로 잡는다
 */
function numberBindings(text: string): [NumberBinding[], NumberBinding[]] {
  const normalized = normalizeText(text, 'NFKC');
  const sino = sinoNumerals(normalized);
  // 수사는 앞이 한글이 아닐 때만 잡히므로 항상 낱말의 첫 글자에서 시작한다
  const sinoStarts = new Set(sino.map((n) => n.at));
  const numbers: BindingToken[] = [
    ...[...normalized.matchAll(NUMBER)].map((m) => ({ at: m.index, end: m.index + m[0].length, number: m[0].toLowerCase(), forms: [] })),
    ...sino.map((n) => ({ at: n.at, end: n.end, number: n.token, forms: [] })),
  ];
  const bind = (pattern: RegExp): NumberBinding[] =>
    bindNumbers(numbers, wordTokens(normalized, pattern).filter((token) => !sinoStarts.has(token.at)));
  const latinHangul = bind(LATIN_HANGUL_WORD);
  return [latinHangul, OTHER_SCRIPT.test(normalized) ? bind(ANY_SCRIPT_WORD) : latinHangul];
}

/** 새 글의 짝을 수와 낱말 꼴로 찾는 색인. 옛 글 하나를 볼 때 짝마다 상수 시간이다 */
interface BindingIndex {
  readonly numbers: ReadonlySet<string>;
  readonly numbersByForm: ReadonlyMap<string, ReadonlySet<string>>;
}

function indexBindings(bindings: readonly NumberBinding[]): BindingIndex {
  const numbers = new Set<string>();
  const numbersByForm = new Map<string, Set<string>>();
  for (const binding of bindings) {
    for (const number of binding.numbers) numbers.add(number);
    for (const form of binding.forms) {
      let set = numbersByForm.get(form);
      if (!set) numbersByForm.set(form, (set = new Set()));
      for (const number of binding.numbers) set.add(number);
    }
  }
  return { numbers, numbersByForm };
}

/**
 * 옛 글의 수가 새 글에서 다른 항목 이름에 붙고, 그 항목 이름은 다른 수에 붙었는지(#1928).
 * 「파티션 12 동시 40」과 「파티션 40 동시 12」는 수와 낱말이 모두 같아 포함 비율로는 못 가른다.
 */
function hasSwappedBinding(oldBindings: readonly NumberBinding[], next: BindingIndex): boolean {
  return oldBindings.some(({ forms, numbers }) => {
    const nextSets = forms.flatMap((form) => next.numbersByForm.get(form) ?? []);
    return nextSets.length > 0 && numbers.some((number) => next.numbers.has(number) && !nextSets.some((set) => set.has(number)));
  });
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
  const newIndexes = numberBindings(newText).map(indexBindings);
  return (oldText: string): MergeJudgement => {
    const oldFacts = extractFactTokens(oldText);
    const oldWords = extractWordForms(oldText);
    const factContainment = containment(oldFacts, newFacts);
    const words = wordContainment(oldWords, newForms);
    // 옛 글에서 사실도 낱말도 못 뽑으면 비교할 것이 없다. 비어 있다는 이유로 덮어쓰지 않는다
    const comparable = oldFacts.size + oldWords.length > 0;
    const swappedBinding = numberBindings(oldText).some((bindings, i) => hasSwappedBinding(bindings, newIndexes[i]!));
    return {
      accept: comparable && factContainment >= thresholds.factFloor && words >= thresholds.wordFloor && !swappedBinding,
      factContainment,
      wordContainment: words,
      swappedBinding,
    };
  };
}

export function judgeMerge(oldText: string, newText: string, thresholds: MergeJudgeThresholds): MergeJudgement {
  return createMergeJudge(newText, thresholds)(oldText);
}
