import { clipCodePoints, codePointLength, DIRECTIVE_POLICY } from './select.js';
import { stripBundles, type StripRule } from './strip.js';
import type { CaseSearchSkipReason } from './types.js';

export type { CaseSearchSkipReason } from './types.js';

export type CaseSearchPlan =
  | { readonly kind: 'skip'; readonly reason: CaseSearchSkipReason }
  | { readonly kind: 'search'; readonly query: string; readonly stripped: boolean };

const ISSUE_REF = /(?:#|이슈\s*|(?<![a-z])(?:issue|pr|pull\s*request)\s*)(\d{2,5})(?!\d)/giu;
const PATH_OR_FILE =
  /(?:~|\.{1,2})?(?:\/[\w@.-]+){2,}|[\w@.-]+(?:\/[\w@.-]+){2,}|\b[\w-]+(?:\.[\w-]+)*\.(?:tsx?|mts|jsx?|md|json|jsonl|sh|py|sql|ya?ml|toml|css|html|txt|log|db|env)\b/gu;
const IDENTIFIER =
  /\b(?:[A-Za-z][A-Za-z0-9]*(?:[_-][A-Za-z0-9]+)+|[a-z]+[A-Z][A-Za-z0-9]*|[A-Z]{2,}[A-Z0-9]*(?:_[A-Z0-9]+)+)\b/gu;
const ENGLISH_WORD = /[A-Za-z]{3,}/gu;
const KOREAN_WORD = /[가-힣]{2,}/gu;
// 한글과 영문 밖의 글자(가나, 한자, 키릴, 악센트 라틴 등). 말투 낱말 목록이 없는 글이라 두 글자 이상이면 낱말로 센다.
const OTHER_SCRIPT_WORD = /(?:(?![A-Za-z가-힣])[\p{L}\p{M}]){2,}/gu;
const ACRONYM = /(?<![\w-])[A-Z]{2,5}(?![\w-])/gu;
const VERSION = /(?<![\w.])(?:v?\d+\.\d+\.\d+|v\d+\.\d+)(?![\w.])/gu;

const ENGLISH_FILLER = new Set(
  (
    'the and for with this that from into have are you can will not but use get let just now yes okay continue ' +
    'proceed please run does did how what why when who which there their then than also all any each some more ' +
    'most such only own same too very was were been being has had its our out off over under again once here ' +
    'thanks thank hello hey ok'
  ).split(' '),
);

// 말투 낱말은 줄기와 허용한 어미 꼴로만 걸러 낸다. 줄기로 시작하는 명사(그래프, 확인서, 대한항공)는 남긴다.
const KOREAN_FILLER =
  /^(?:진행|계속|확인|부탁|해주|해줘|해봐|맞아|맞다|알았|알겠|좋아|그래|그럼|그렇|오케이|이어|마저|마무리|그냥|바로|먼저|일단|지금|다시|한번|제대로|빨리|얼른|끝까지|전부|모두|다음|이거|저거|그거|이건|그건|이게|그게|어떻|무엇|뭐야|뭔가|이렇|저렇|여기|거기|하자|합니|입니|있어|없어|되어|해서|하고|하면|하는|한다|해야|하지|대한|통해|위해|대해|같은|이런|그런|저런|어떤|모든|하나|까지|부터|에서|으로|에게|처럼|보다|안녕|감사|고마|수고|고생)(?:요|해|해줘|해줘요|해주세요|세요|했어|했어요|했다|합니다|합시다|해라|줘|줘요|돼|됐어|야|이야|하세요|하세요)?$/u;

const LOG_LINE =
  /^\s*(?:\d{4}-\d\d-\d\d[ T]\d\d:|\d\d:\d\d:\d\d|at\s+\S+\s*\(|\$\s|[{}\]]|"\w+"\s*:|\[\s*[{"]|[-+]{3}\s|@@\s|[0-9a-f]{7,}\s)/u;
const LOG_LEVEL_LINE = /^\s*(?:\[(?:INFO|WARN|WARNING|ERROR|DEBUG|TRACE)\]|(?:INFO|WARN|WARNING|ERROR|DEBUG|TRACE)\s*[:\]|])/u;
const FENCE = /```[\s\S]*?```/gu;
const URL = /https?:\/\/\S+/giu;

const MIN_WORDS_WITHOUT_STRONG_TERM = 2;
// 이전 규칙(10자 미만 건너뛰기)이 검색하던 한 낱말 발화(`how to deploy`)는 계속 검색한다.
const MIN_CHARS_FOR_ONE_WORD = 10;

function prose(text: string): string {
  return text
    .replace(FENCE, ' ')
    .replace(/```/gu, ' ')
    .replace(URL, ' ')
    .split('\n')
    .filter((line) => !LOG_LINE.test(line) && !LOG_LEVEL_LINE.test(line))
    .join('\n');
}

function lettersOnly(text: string): string {
  return text.replace(PATH_OR_FILE, ' ').replace(IDENTIFIER, ' ').replace(ISSUE_REF, ' ');
}

function unique(terms: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const term of terms) {
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(term);
  }
  return out;
}

// UUID 와 해시 조각은 같은 말을 다시 만나지 못한다. 대화 상대 id 가 질의 앞자리를 채우지 않게 뺀다.
const isHashLike = (part: string): boolean => /^[0-9a-f]+$/iu.test(part) && /\d/u.test(part) && /[a-f]/iu.test(part);
const isOpaqueId = (term: string): boolean =>
  /[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}/iu.test(term) || term.split(/[-_]/u).some((part) => part.length >= 8 && isHashLike(part));

// follow-up, go-ahead 같은 영어 합성어는 식별자가 아니다. 숫자나 밑줄이 있거나 하이픈이 둘 이상이어야 식별자로 본다.
const isPlainHyphenWord = (term: string): boolean =>
  !term.includes('_') && !/\d/u.test(term) && term.split('-').length < 3 && /^[A-Za-z]+-[A-Za-z]+$/u.test(term);

const trimPunct = (term: string): string => term.replace(/^[.,;:()'"`]+|[.,;:()'"`]+$/gu, '');

interface TopicTerms {
  readonly strong: readonly string[];
  readonly words: readonly string[];
}

function extractTopicTerms(prompt: string): TopicTerms {
  const head = prose(clipCodePoints(prompt, DIRECTIVE_POLICY.queryMaxChars));
  const issues = [...head.matchAll(ISSUE_REF)].map((m) => `#${m[1]}`);
  const paths = (head.match(PATH_OR_FILE) ?? [])
    .map(trimPunct)
    .filter((t) => t.length >= 3 && !isOpaqueId(t) && !/^[\d/.-]+$/u.test(t));
  const hyphenated = (head.match(IDENTIFIER) ?? []).map(trimPunct).filter((t) => !isOpaqueId(t));
  const identifiers = hyphenated.filter((t) => !isPlainHyphenWord(t));
  const versions = head.match(VERSION) ?? [];
  const rest = lettersOnly(head);
  const acronyms = (rest.match(ACRONYM) ?? []).filter((w) => !ENGLISH_FILLER.has(w.toLowerCase()));
  const english = (rest.match(ENGLISH_WORD) ?? []).filter((w) => !ENGLISH_FILLER.has(w.toLowerCase()));
  const korean = (rest.match(KOREAN_WORD) ?? []).filter((w) => !KOREAN_FILLER.test(w));
  const otherScript = rest.match(OTHER_SCRIPT_WORD) ?? [];
  const plainHyphenWords = hyphenated.filter(isPlainHyphenWord);
  return {
    strong: unique([...issues, ...paths, ...identifiers, ...versions, ...acronyms]),
    words: unique([...plainHyphenWords, ...english, ...korean, ...otherScript]),
  };
}

/**
 * 지침 훅이 사례 검색을 할지 정한다. LLM 을 부르지 않는다.
 * 질의는 발화 앞 500자 그대로다. 낱말만 남긴 질의는 7일치 재생에서 붙는 사례 줄이 줄어(197줄에서 147줄) 쓰지 않는다.
 * 건너뛸 접두사로 시작하면 통째로 건너뛴다. 그렇지 않으면 떼어 낼 안내 묶음(stripRules)을 뗀 남은 글로 검색한다.
 * 묶음만 있던 발화는 건너뛴다. 규칙이 없거나 걸리는 묶음이 없으면 발화 전체가 질의 후보다.
 */
export function planCaseSearch(
  prompt: string,
  skipPrefixes: readonly string[] = [],
  stripRules: readonly StripRule[] = [],
): CaseSearchPlan {
  const lead = prompt.trimStart();
  if (lead.startsWith('<task-notification>')) return { kind: 'skip', reason: 'task-notification' };
  if (skipPrefixes.some((prefix) => lead.startsWith(prefix))) return { kind: 'skip', reason: 'skip-prefix' };

  const { text, stripped } = stripBundles(prompt, stripRules);
  if (stripped) {
    if (text === '') return { kind: 'skip', reason: 'bundle-only' };
    // 묶음 뒤에 알림이나 건너뛸 안내가 이어지는 발화도 알아본다.
    if (text.startsWith('<task-notification>')) return { kind: 'skip', reason: 'task-notification' };
    if (skipPrefixes.some((prefix) => text.startsWith(prefix))) return { kind: 'skip', reason: 'skip-prefix' };
  }
  const body = stripped ? text : prompt;

  const { strong, words } = extractTopicTerms(body);
  const oneWordInLongPrompt = words.length === 1 && codePointLength(body.trim()) >= MIN_CHARS_FOR_ONE_WORD;
  if (strong.length === 0 && words.length < MIN_WORDS_WITHOUT_STRONG_TERM && !oneWordInLongPrompt) {
    return { kind: 'skip', reason: 'no-topic' };
  }
  return { kind: 'search', query: clipCodePoints(body, DIRECTIVE_POLICY.queryMaxChars), stripped };
}
