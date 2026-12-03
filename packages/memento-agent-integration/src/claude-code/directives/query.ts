import { clipCodePoints, DIRECTIVE_POLICY } from './select.js';

export type CaseSearchSkipReason = 'task-notification' | 'no-topic';

export type CaseSearchPlan =
  | { readonly kind: 'skip'; readonly reason: CaseSearchSkipReason }
  | { readonly kind: 'search'; readonly query: string };

const ISSUE_REF = /(?:#|이슈\s*|issue\s*|pr\s*|pull\s*request\s*)(\d{2,5})(?!\d)/giu;
const PATH_OR_FILE =
  /[\w@~.-]*\/[\w@~./-]*[\w-]|\b[\w-]+(?:\.[\w-]+)*\.(?:tsx?|mts|jsx?|md|json|jsonl|sh|py|sql|ya?ml|toml|css|html|txt|log|db|env)\b/giu;
const IDENTIFIER =
  /\b(?:[A-Za-z][A-Za-z0-9]*(?:[_-][A-Za-z0-9]+)+|[a-z]+[A-Z][A-Za-z0-9]*|[A-Z]{2,}[A-Z0-9]*(?:_[A-Z0-9]+)+)\b/gu;
const ENGLISH_WORD = /[A-Za-z]{3,}/gu;
const KOREAN_WORD = /[가-힣]{2,}/gu;

const ENGLISH_FILLER = new Set(
  (
    'the and for with this that from into have are you can will not but use get let just now yes okay continue ' +
    'proceed please run does did how what why when who which there their then than also all any each some more ' +
    'most such only own same too very was were been being has had its our out off over under again once here'
  ).split(' '),
);

// 어미와 조사가 붙은 말투 낱말을 줄기째 걸러 낸다. 길이 상한은 「확인서」 같은 명사를 지키려는 것이다.
const KOREAN_FILLER_STEM =
  /^(진행|계속|확인|부탁|해주|해줘|해봐|맞아|맞다|알았|알겠|좋아|그래|그럼|그렇|오케이|이어|마저|마무리|그냥|바로|먼저|일단|지금|다시|한번|제대로|빨리|얼른|끝까지|전부|모두|다음|이거|저거|그거|이건|그건|이게|그게|어떻|무엇|뭐야|뭔가|이렇|저렇|여기|거기|하자|합니|입니|있어|없어|되어|해서|하고|하면|하는|한다|해야|하지|대한|통해|위해|대해|같은|이런|그런|저런|어떤|모든|하나)[가-힣]{0,3}$/u;

const LOG_LINE =
  /^\s*(?:\d{4}-\d\d-\d\d[ T]\d\d:|\d\d:\d\d:\d\d|\[?(?:INFO|WARN|WARNING|ERROR|DEBUG|TRACE)\b|at\s+\S+\s*\(|[$>]\s|[{}\]]|"\w+"\s*:|\[\s*[{"\d]|[-+]{3}\s|@@\s|[0-9a-f]{7,}\s)/iu;
const FENCE = /```[\s\S]*?(?:```|$)/gu;
const URL = /https?:\/\/\S+/giu;

const MIN_WORDS_WITHOUT_STRONG_TERM = 2;

function prose(text: string): string {
  return text
    .replace(FENCE, ' ')
    .replace(URL, ' ')
    .split('\n')
    .filter((line) => !LOG_LINE.test(line))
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
const isOpaqueId = (term: string): boolean =>
  term.split(/[-_]/u).some((part) => part.length >= 4 && /^[0-9a-f]+$/iu.test(part) && /\d/u.test(part) && /[a-f]/iu.test(part));

const trimPunct = (term: string): string => term.replace(/^[.,;:()'"`]+|[.,;:()'"`]+$/gu, '');

interface TopicTerms {
  readonly strong: readonly string[];
  readonly words: readonly string[];
}

function extractTopicTerms(prompt: string): TopicTerms {
  const head = prose(clipCodePoints(prompt, DIRECTIVE_POLICY.queryMaxChars));
  const issues = [...head.matchAll(ISSUE_REF)].map((m) => `#${m[1]}`);
  const paths = (head.match(PATH_OR_FILE) ?? []).map(trimPunct).filter((t) => t.length >= 3 && t.length <= 80 && !isOpaqueId(t));
  const identifiers = (head.match(IDENTIFIER) ?? []).map(trimPunct).filter((t) => !isOpaqueId(t));
  const rest = lettersOnly(head);
  const english = (rest.match(ENGLISH_WORD) ?? []).filter((w) => !ENGLISH_FILLER.has(w.toLowerCase()));
  const korean = (rest.match(KOREAN_WORD) ?? []).filter((w) => !KOREAN_FILLER_STEM.test(w));
  return { strong: unique([...issues, ...paths, ...identifiers]), words: unique([...english, ...korean]) };
}

/**
 * 지침 훅이 사례 검색을 할지 정한다. LLM 을 부르지 않는다.
 * 질의는 발화 앞 500자 그대로다. 낱말만 남긴 질의는 7일치 재생에서 붙는 사례 줄이 줄어(197줄에서 147줄) 쓰지 않는다.
 */
export function planCaseSearch(prompt: string): CaseSearchPlan {
  if (prompt.trimStart().startsWith('<task-notification>')) return { kind: 'skip', reason: 'task-notification' };

  const { strong, words } = extractTopicTerms(prompt);
  if (strong.length === 0 && words.length < MIN_WORDS_WITHOUT_STRONG_TERM) {
    return { kind: 'skip', reason: 'no-topic' };
  }
  return { kind: 'search', query: clipCodePoints(prompt, DIRECTIVE_POLICY.queryMaxChars) };
}
