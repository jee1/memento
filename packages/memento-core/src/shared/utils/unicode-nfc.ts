/**
 * 들어오는 글을 NFC 로 맞춘다. 같은 글의 NFD 판(macOS 파일 이름, 일부 PDF 글, 자모로 쪼갠 한글, e 와 결합 부호로 쓴 é)은
 * 눈에는 같아도 FTS5 unicode61 에서 다른 토큰이 되고 내용 해시와 같은 글 판정이 갈린다.
 * NFKC 는 글자 자체를 바꾸므로(㈜, 전각 문자, 위첨자) 쓰지 않는다.
 * NFC 도 일부 글자를 다른 코드 포인트로 바꾼다. CJK 호환 한자(한국어 한자 변환이 내는 KS X 1001 의 읽기별 한자)와
 * Ω(U+2126), Å(U+212B), K(U+212A) 같은 기호(KS X 1001 기호 입력)다. macOS(HFS+) 정규화와 같은 구간
 * (U+2000~U+2FFF, U+F900~U+FAFF, U+2F800~U+2FAFF)은 그대로 두고 나머지만 맞춘다.
 */
const KEPT_AS_GIVEN = /([\u{2000}-\u{2FFF}\u{F900}-\u{FAFF}\u{2F800}-\u{2FAFF}]+)/u;

/**
 * 한 글자에 이어 붙는 결합 문자의 상한. 유니코드 Stream-Safe Text Format(UAX #15)의 30개를 따른다. 실제 언어의 글은 넘지 않는다.
 * 부류는 정규화가 앞 글자에 붙이는 글자 전부다. 반각 탁점과 반탁점(U+FF9E, U+FF9F)은 NFKC 에서만 결합 문자가 된다.
 */
const MAX_MARK_RUN = 30;
/** 구간의 첫 글자부터 31개. 수는 MAX_MARK_RUN + 1 이다 */
const LONG_MARK_RUN = /(?<![\p{M}\u{FF9E}\u{FF9F}])[\p{M}\u{FF9E}\u{FF9F}]{31}/u;
/** 결합 문자가 하나도 없는 글(대부분)은 LONG_MARK_RUN 의 뒤돌아보기 검사를 건너뛴다. 그 검사는 글자마다 돌아 몇 배 비싸다 */
const ANY_MARK = /[\p{M}\u{FF9E}\u{FF9F}]/u;
const NOT_MARK = /[^\p{M}\u{FF9E}\u{FF9F}]/u;

/** 상한을 넘는 결합 문자 구간은 onRun 이, 그 사이 글은 onText 가 맡는다. */
function mapAroundLongMarkRuns(text: string, onText: (part: string) => string, onRun: (run: string) => string): string {
  if (!ANY_MARK.test(text) || !LONG_MARK_RUN.test(text)) return onText(text);
  const runStart = new RegExp(LONG_MARK_RUN, 'gu');
  const notMark = new RegExp(NOT_MARK, 'gu');
  const parts: string[] = [];
  let done = 0;
  for (let run = runStart.exec(text); run !== null; run = runStart.exec(text)) {
    notMark.lastIndex = runStart.lastIndex;
    const end = notMark.exec(text)?.index ?? text.length;
    parts.push(onText(text.slice(done, run.index)), onRun(text.slice(run.index, end)));
    done = end;
    runStart.lastIndex = end;
  }
  parts.push(onText(text.slice(done)));
  return parts.join('');
}

/**
 * `String.prototype.normalize` 대신 쓴다. 결합 문자가 상한을 넘게 이어진 구간은 받은 그대로 두고 나머지를 맞춘다.
 * 저장된 글도 다시 이리로 오므로, 글을 비교하거나 찾는 자리는 normalize 를 직접 부르지 않는다.
 */
export function normalizeText(text: string, form: 'NFC' | 'NFKC'): string {
  return mapAroundLongMarkRuns(text, (part) => part.normalize(form), (run) => run);
}

/** 이어진 결합 문자를 상한까지만 남긴다. 안에서 정규화하는 라이브러리에 넘길 사본에만 쓰고 저장할 글에는 쓰지 않는다 */
export function clipMarkRuns(text: string): string {
  return mapAroundLongMarkRuns(text, (part) => part, (run) => Array.from(run.slice(0, MAX_MARK_RUN * 2)).slice(0, MAX_MARK_RUN).join(''));
}

export function toNfc(text: string): string {
  return mapAroundLongMarkRuns(text, nfcKeepingGiven, (run) => run);
}

function nfcKeepingGiven(text: string): string {
  const whole = text.normalize('NFC');
  // 이미 그 꼴이면(대부분) 통째로 맞춘 결과가 같다. 그대로 두는 구간이 없을 때도 통째 결과를 쓴다
  if (whole === text || !KEPT_AS_GIVEN.test(text)) return whole;
  // split 의 잡는 괄호로 홀수 자리가 그대로 두는 구간이다
  return text.split(KEPT_AS_GIVEN).map((part, i) => (i % 2 === 1 ? part : part.normalize('NFC'))).join('');
}

/** 도구 인자와 trigger 값의 정상 깊이는 한 자리 수다. 이보다 깊은 값은 맞추지 않는다 */
const MAX_NFC_DEPTH = 64;

/**
 * JSON 으로 나타내는 값의 키와 안쪽 글을 모두 NFC 로 맞춘다. 저장된 JSON 과 받은 값을 같은 꼴로 비교할 때 쓴다.
 * 직렬화한 글에 걸면 \n 같은 이스케이프와 뒤 결합 부호가 합쳐져 JSON 이 깨지므로 값을 하나씩 돈다.
 */
export function toNfcJson<T>(value: T): T {
  return nfcJsonAt(value, 0);
}

function nfcJsonAt<T>(value: T, depth: number): T {
  if (typeof value === 'string') return toNfc(value) as T;
  // 너무 깊은 값은 맞추지 않고 그대로 돌려준다(이 변경 전과 같은 동작, 재귀 스택 넘침 방지)
  if (depth >= MAX_NFC_DEPTH) return value;
  if (Array.isArray(value)) return value.map((item: unknown) => nfcJsonAt(item, depth + 1)) as T;
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [toNfc(key), nfcJsonAt(item, depth + 1)])) as T;
}

/**
 * JSON 을 직렬화한 글을 NFC 로 맞춘다. 문자열 토큰만 고치고 숫자, 키 순서, 중복 키, 공백은 바이트 그대로 둔다
 * (다시 직렬화하면 큰 정수와 1e400 이 바뀌고 중복 키가 합쳐진다). 글 전체에 글자 단계 NFC 를 걸지 않는 것은
 * `\n` 같은 이스케이프와 뒤 결합 부호를 합쳐 JSON 을 깨뜨리기 때문이다. JSON 이 아니면 글자 단계로 맞춘다.
 */
export function toNfcJsonText(value: string): string {
  if (toNfc(value) === value && !value.includes('\\u')) return value;
  try {
    JSON.parse(value);
  } catch {
    return toNfc(value);
  }
  return replaceStringTokens(value);
}

/**
 * JSON 이 맞으면 따옴표는 문자열 안에만 있어 왼쪽부터 잡은 토큰이 문자열 토큰과 같다. 정규식은 아주 긴 토큰
 * (약 1000만 글자)에서 RangeError 를 던져 080 이 롤백되고 서버가 못 떠서, 스택을 쓰지 않는 반복으로 훑는다.
 */
function replaceStringTokens(value: string): string {
  const parts: string[] = [];
  let copied = 0;
  let start = value.indexOf('"');
  while (start !== -1) {
    let end = start + 1;
    while (end < value.length && value.charCodeAt(end) !== 0x22) end += value.charCodeAt(end) === 0x5c ? 2 : 1;
    const literal = value.slice(start, end + 1);
    const fixed = nfcStringToken(literal);
    if (fixed !== literal) {
      parts.push(value.slice(copied, start), fixed);
      copied = end + 1;
    }
    start = value.indexOf('"', end + 1);
  }
  if (copied === 0) return value;
  parts.push(value.slice(copied));
  return parts.join('');
}

/** 문자열 토큰 하나. 글자가 바뀌지 않으면 그대로, 글자 단계 NFC 가 이스케이프를 깨지 않으면 그 꼴, 아니면 다시 쓴다 */
function nfcStringToken(token: string): string {
  const decoded = JSON.parse(token) as string;
  const fixed = toNfc(decoded);
  if (fixed === decoded) return token;
  const raw = toNfc(token);
  try {
    if (JSON.parse(raw) === fixed) return raw;
  } catch {
    // 이스케이프가 깨진 꼴은 쓰지 않는다
  }
  return JSON.stringify(fixed);
}

/** JSON 을 직렬화한 글로 받는 키. toNfcJsonText 로 맞춘다 */
export const JSON_TEXT_KEYS: ReadonlySet<string> = new Set(['steps', 'trigger_conditions', 'reflection_notes']);

/**
 * 받은 바이트 그대로 두는 키. 파일을 여는 경로(Linux 에서 NFD 이름은 NFC 이름으로 안 열린다)와
 * 다른 표의 행과 같음(=)으로 맞추는 식별자다. 식별자는 마이그레이션 080 이 고쳐 쓰지 않는 표에도 있다.
 * project_id, key, tags, workflow_name, skill_name 은 080 이 옛 행을 NFC 로 고쳐 써서 NFC 로 맞춘다 (#2028).
 */
const AS_GIVEN_KEYS = new Set([
  'path',
  'owner_id',
  'agent_id',
  'session_id',
  'source_session_id',
  'process_id',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/** 도구 인자처럼 JSON 으로 온 값 안의 글을 NFC 로 맞춘다. AS_GIVEN_KEYS 의 값은 그대로 둔다 */
export function toNfcInput<T>(value: T): T {
  return nfcInputAt(value, 0);
}

function nfcInputAt<T>(value: T, depth: number): T {
  if (typeof value === 'string') return toNfc(value) as T;
  // 너무 깊은 값은 맞추지 않고 그대로 넘겨 기존 검증이 판정하게 한다(이 변경 전과 같은 동작)
  if (depth >= MAX_NFC_DEPTH) return value;
  if (Array.isArray(value)) return value.map((item: unknown) => nfcInputAt(item, depth + 1)) as T;
  if (!isPlainObject(value)) return value;
  // fromEntries 는 자기 속성으로 만든다. JSON 의 "__proto__" 키를 대입하면 새 객체의 원형이 바뀐다
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, nfcInputValue(key, item, depth)]),
  ) as T;
}

function nfcInputValue(key: string, item: unknown, depth: number): unknown {
  if (AS_GIVEN_KEYS.has(key)) return item;
  if (JSON_TEXT_KEYS.has(key) && typeof item === 'string') return toNfcJsonText(item);
  return nfcInputAt(item, depth + 1);
}
