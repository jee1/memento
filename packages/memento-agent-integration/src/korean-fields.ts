/**
 * 한글 이름을 따옴표로 싼 칸(`"비밀번호": "값"`). JSON 과 코드의 객체, 글로 적은 JSON 을 함께 읽는다.
 *
 * 영문 이름 칸처럼 값을 통째로 가린다. 한글 이름은 화면 문구나 설명의 제목으로도 쓰므로 그런 글은 그대로 둔다.
 */
import { KOREAN_SECRET_NAME } from './next-names.js';
import { ALGORITHM, isDescribed, isPasswordLike, isPlainInSentence, koreanRule, MARKS, NAME_IN_VALUE } from './sentence-values.js';
import {
  FILE_EXTENSION, hasMixedCharacters, isAssignedReference, isCheckResult, isCountPrefix, isNamedHolder, isPlainField, isPlainValue, MAX_JUDGED_VALUE,
  PLACEHOLDER, PLAIN_URL, PLAIN_WORD, RELATIVE_PATH, ROOTED_PATH,
} from './text-redaction-exemptions.js';
import type { Mark } from './text-redaction.js';
import type { RedactionRule } from './types.js';

function pattern(source: string, flags: string): RegExp {
  // eslint-disable-next-line security/detect-non-literal-regexp -- 이 파일의 고정 상수 조각만 잇는다
  return new RegExp(source, flags);
}

/** 이름의 끝. `DB 비밀번호`, `비밀번호 2` 처럼 앞의 글과 뒤의 번호를 함께 읽는다. */
const NAME_END = String.raw`(${KOREAN_SECRET_NAME})[\s\d]{0,3}`;
const KEY = pattern(`${NAME_END}$`, 'i');
/** 1: 이름, 2: 이름을 닫는 따옴표, 4: 구분 */
const FIELD = pattern(String.raw`${NAME_END}(\\{0,64}(["'])\3{0,2})\]?(\s{0,40}(?::=|=>|={1,3}|:)\s{0,40})`, 'gi');
/** 값을 여는 따옴표. 1: 이스케이프, 2: 따옴표. 겹쳐 적은 따옴표도 읽는다. */
const OPENER = /(\\{0,64})(["'])(?:\2{1,2}(?=[^\s"',;:)\]}\\]))?/y;
const QUOTE_OR_LINE_END = /["'\r\n]/g;
/** 빈칸과 글로 적은 줄바꿈 */
const GAP = String.raw`(?:\s|\\{1,64}[nrt]){0,200}`;
/** 작은따옴표로 연 값을 닫지 않은 채 바깥 JSON 의 글이 끝나고 다음 칸이 이어지는 자리 */
const OUTER_END = pattern(
  String.raw`"${GAP}(?:(?:[}\]]${GAP}){1,8}\\{0,64}"|(?:[}\]]${GAP}){0,8}(?:$|[\r\n]|,${GAP}(?:\\{0,64}["{[\d-]|true|false|null)))`, 'y');
/** 같은 줄에서 작은따옴표 값이 닫히는 자리. 바깥 JSON 의 다음 칸으로는 넘어가지 않는다. */
const CLOSED_LATER = /(?:(?!"\s{0,20}:)[^'\r\n]){0,128}'\s{0,20}(?:[,}\]\r\n]|$)/y;
/** 바깥 JSON 의 글이 끝나고 다른 칸이나 괄호가 이어지는 자리 */
const OUTER_CLOSED = /["']\s{0,40}(?:[,}\]]|$)/y;
const MAX_ESCAPES = 130;
const BARE_VALUE = pattern(String.raw`[^\s,;"'\x60\\{}[\]]{1,${MAX_JUDGED_VALUE}}`, 'y');
/** 배열의 원소 사이에 오는 글: 이미 가린 표식, 글로 적은 줄바꿈, 빈칸, 쉼표, 괄호 */
const BETWEEN_ITEMS = /\[REDACTED:[^\]\r\n]{1,64}\]|\\{1,64}[nrt]|[\s,[\]]/y;
const MAX_BETWEEN = 2000;

const NUMBER = /^[-+]?\d[\d.,]*(?:e[-+]?\d{1,4})?$/i;
/** 토큰의 개수를 뜻하는 이름의 앞부분 */
const KOREAN_COUNT = /(?:최대|최소|입력|출력|총|전체|누적|사용|사용한|남은|잔여|평균|캐시|프롬프트|응답|컨텍스트|문맥|추론|생성|완성|읽기|쓰기|일일|하루|월간|월별|분당|시간당)\s?$/;
/** 끊어 적거나 단위를 붙인 개수: `128,000`, `128k` */
const WRITTEN_COUNT = /^\d{1,3}(?:(?:,\d{3})+|(?:\.\d{1,2})?\s?[kKmMbB])$/;
/** 값 대신 적은 상태나 방식 */
const STATE = /^(?:valid|invalid|expired|active|inactive|missing|present|unset|enabled|disabled|empty|revoked|issued|bearer|basic|n\/a|tbd)$/i;
/** 가린 자리를 나타내는 기호, 글을 채워 넣을 자리 */
const FILL_IN = /^(?:[*•●._\-–—?…\s]+|x{3,}|%[sd]|%\([a-z_]{1,40}\)[sd]|[#$]?\{[a-z_.]{0,40}\})$/i;
/** 화면 문구와 설명에 쓰는 낱말 */
const DISPLAY_WORD =
  /(?<![\w-])(?:passwords?|passcodes?|passphrase|passwort|kennwort|senha|clave|mot de passe|wachtwoord|pw|pwd|pin|tokens?|jeton|secrets?|keys?|cipher|encryption|encrypted|credentials?|characters?|chars|digits|letters|days|hours|minutes|times|attempts)(?![\w-])/i;
/** 칸이나 변수의 이름: `user_password`, `accessToken` */
const NAME_OF_FIELD =
  /^(?:(?:[a-z]{1,20}[_-]){1,4}(?:password|passwd|pwd|token|secret|key)|[a-z]{1,20}(?:[A-Z][a-z]{1,20}){0,3}(?:Password|Passwd|Pwd|Token|Secret|Key)|(?:[A-Z]{1,20}_){1,5}[A-Z]{1,20})$/;
/** 이름의 한 마디. 숫자와 뒤섞인 대소문자가 들면 이름으로 보지 않는다. */
const PART = String.raw`(?:[A-Z]?[a-z]{1,16}(?:[A-Z][a-z]{2,16}){0,3}|[A-Z]{2,16})`;
/** 밑줄, 점, `#`, `--` 로 이은 이름: `users.password_hash`, `#password-input`, `--password-stdin` */
const JOINED_NAME = pattern(String.raw`^(?:${PART}(?:[_.]${PART}){1,6}|(?:#|--)${PART}(?:[-_]${PART}){0,6})$`, '');
/** 이름과 호출을 낱말로 나눈 조각: `passwordHash` 는 `password` 와 `Hash` */
const NAME_WORDS = /[A-Z]?[a-z]+|[A-Z]+/g;
/** 코드의 이름에 쓰는 낱말. 사람이 지은 비밀번호나 무작위 글자와 나눈다. */
const CODE_WORD = pattern(`^(?:${[
  'pass(?:word|wd|code|phrase)?s?|pwd|tokens?|secrets?|keys?|credentials?|auth|email|login|signup|signin|users?|accounts?|sessions?|members?|clients?|admin|profile',
  'forms?|fields?|errors?|labels?|inputs?|messages?|placeholder|title|hint|help|button|link|text|value|name|id|type|data|state|status|list|page|view|modal|dialog|table|column',
  'config|settings|env|props|params|options|args|common|schema|model|entity|dto|api|app|db|http|url|uri|path|file|header|body|request|response|query|stdin|stdout',
  'hash|hashed|salt|encoded|encrypted|required|invalid|valid|missing|mismatch|expired|expires|expiry|min|max|length|count|limit|size|policy|rule|strength|pattern|format',
  'new|old|current|confirm|confirmation|reset|change|update|create|delete|forgot|access|refresh|private|public|service|provider|store|manager|validator|validation',
].join('|')})$`, 'i');
/** 부르는 함수에 쓰는 낱말 */
const CALL_WORD =
  /^(?:get|set|read|load|fetch|find|make|build|generate|gen|issue|sign|verify|compare|check|validate|random|bytes|crypto|uuid|nanoid|string|number|optional|faker|internet|expect|any|process|getenv|environ|encrypt|decrypt|mask|redact|prompt|sha|jwt|bcrypt|digest|encode|decode)$/i;
/** 이름을 딴 부품: `PasswordInput` */
const COMPONENT =
  /^(?:[A-Z][a-z]{1,16}){0,2}(?:Password|Passcode|Token|Secret|Key|Credentials?)(?:Input|Field|Form|Label|Box|Hash|Type|Policy|Rule|Reset|Error|Provider|Service|Manager|Store|Validator|Schema|Dto|Props)$/;
/** 폴더나 파일 이름의 마디. 숫자는 끝에 네 자리까지 온다. */
const PATH_PART = String.raw`[@_.]{0,2}${PART}(?:[-_.]{1,2}${PART}){0,6}[-_]{0,2}`;
/** 줄 번호를 붙인 파일. 폴더가 없으면 코드의 확장자만 본다. 1: 폴더, 2: 확장자 */
const FILE_LINE = pattern(String.raw`^((?:${PATH_PART}\d{0,4}/){0,12})${PATH_PART}(\.[a-z]{1,5})(?::\d{1,6}){1,2}$`, '');
const CODE_EXTENSION = /^\.(?:[cm]?[jt]sx?|py|go|java|md|json|html?|css|ya?ml|sql|toml)$/;
/** 점으로 이은 호출, 인자 없는 호출. 인자는 이름과 세 자리까지의 수만 읽는다. */
const ARGUMENTS = String.raw`\((?:[A-Za-z_.]{1,40}|\d{1,3})(?:,\s?(?:[A-Za-z_.]{1,40}|\d{1,3})){0,4}\)`;
const CODE_CALL = pattern(String.raw`^(?:new\s)?[A-Za-z_]{1,40}(?:(?:\(\)|(?<=\.[A-Za-z_]{1,40})${ARGUMENTS})?\.[A-Za-z_]{1,40}){0,8}(?:\(\)|(?<=\.[A-Za-z_]{1,40})${ARGUMENTS})$`, '');
const TYPE_NAME = String.raw`(?:string|number|boolean|bigint|symbol|object|undefined|null|unknown|any|never|void|str|int|bytes|None|Buffer|Uint8Array|Date)(?:\[\])?`;
const TYPE_EXPRESSION = pattern(String.raw`^${TYPE_NAME}(?:\s?\|\s?${TYPE_NAME}){0,8}$`, '');
const BEYOND_ASCII = /[^\x00-\x7F]/; // eslint-disable-line no-control-regex -- ASCII 밖의 글자
const WORDS = /[!-~]{8,}/g;
const VARIABLE_OR_CALL = /^[A-Za-z_$][\w$.]*(?:\(|$)/;

/** 칸의 이름이 비밀 값의 한글 이름으로 끝나면 이름과 그 앞의 글 */
function readKey(key: string): { rule: RedactionRule; before: string } | undefined {
  const found = KEY.exec(key);
  return found ? { rule: koreanRule(found[1] ?? ''), before: key.slice(0, found.index) } : undefined;
}

/** 개수와 비밀 숫자를 나눈다. 토큰은 개수로 적는 일이 많아 여섯 자리부터 본다. */
function isSecretNumber(value: string, before: string, rule: RedactionRule): boolean {
  if (rule === 'TOKEN' && (KOREAN_COUNT.test(before) || isCountPrefix(before) || /^\d{1,6}000$/.test(value))) return false;
  return value.replace(/\D/g, '').length >= (rule === 'TOKEN' ? 6 : 4);
}

const nameWords = (value: string): string[] => value.match(NAME_WORDS) ?? [];

/** 코드의 낱말로만 이은 이름인지 */
function isCodeName(value: string): boolean {
  return JOINED_NAME.test(value) && nameWords(value).every((word) => CODE_WORD.test(word));
}

/** 코드의 낱말이 둘 넘게 든 호출인지: `generateToken()`, `crypto.randomBytes(32)`. 한 글자 이름은 세지 않는다. */
function isCodeCall(value: string): boolean {
  const words = CODE_CALL.test(value) ? nameWords(value.replace(/^new\s/, '')).filter((word) => word.length > 1) : [];
  return words.length > 1 && words.every((word) => CODE_WORD.test(word) || CALL_WORD.test(word));
}

function isFileLine(value: string): boolean {
  const [, folder, extension = ''] = FILE_LINE.exec(value) ?? [];
  return CODE_EXTENSION.test(extension) || (Boolean(folder) && FILE_EXTENSION.test(extension));
}

/** 코드에 적은 이름, 파일의 줄, 호출, 형식인지 */
const isCodeText = (value: string): boolean =>
  NAME_OF_FIELD.test(value) || COMPONENT.test(value) || isCodeName(value) || isFileLine(value) || isCodeCall(value) || TYPE_EXPRESSION.test(value);

/** 참조, 경로, 주소, 상태, 알고리즘처럼 값 대신 적은 글인지 */
function isPlainText(value: string, before: string, rule: RedactionRule): boolean {
  return isAssignedReference(value) || isNamedHolder(value) || PLAIN_WORD.test(value) || isPlainField(before, value, rule)
    || STATE.test(value) || isCheckResult(value) || FILL_IN.test(value) || ALGORITHM.test(value) || isCodeText(value)
    || (PLACEHOLDER.test(value) && !isPasswordLike(value.slice(1, -1))) || PLAIN_URL.test(value)
    || (ROOTED_PATH.test(value) && !/^[/\\][^/\\]*\d[^/\\]*$/.test(value)) || (RELATIVE_PATH.test(value) && !/\d/.test(value))
    || (!hasMixedCharacters(value) && isPlainInSentence(value, true));
}

/** 설명에 비밀번호다운 낱말이 들었는지. 첫 낱말은 뒤에 설명을 붙인 값일 때가 많아 넓게 본다. */
function holdsSecretWord(value: string): boolean {
  return (value.match(WORDS) ?? []).some((written) => {
    const word = written.replace(/^["'`(<]+|["'`(<[)>\].,:;]+$/g, '');
    if (!isPasswordLike(word) || ALGORITHM.test(word)) return false;
    if (!isDescribed(word)) return true;
    return value.startsWith(written) && /\d/.test(word) && !/[(=]|\d-/.test(word) && (!NAME_IN_VALUE.test(word) || /\d\D{0,3}\d\D{0,3}\d/.test(word));
  });
}

/** 따옴표로 싼 값이 비밀인지 */
function isSecretText(written: string, before: string, rule: RedactionRule): boolean {
  const whole = written.slice(0, MAX_JUDGED_VALUE).replace(/\\+(?=["'\\])/g, '');
  const value = whole.replace(MARKS, ' ').trim(); // 앞에서 가린 자리는 빼고 남은 글로 판정한다
  if (value !== whole.trim() && NAME_IN_VALUE.test(value) && !/\d/.test(value) && !isPasswordLike(value)) return false;
  if (rule === 'TOKEN' && WRITTEN_COUNT.test(value)) return false;
  if (NUMBER.test(value)) return isSecretNumber(value, before, rule);
  if (value.length < 4 || isPlainText(value, before, rule)) return false;
  const isDisplayed = DISPLAY_WORD.test(value) && (/\s/.test(value) || !/\d/.test(value));
  return isDisplayed || BEYOND_ASCII.test(value) ? holdsSecretWord(value) : true;
}

/** JSON 으로 읽은 칸의 값을 가릴 규칙. 가리지 않으면 undefined. */
export function koreanFieldRule(key: string, value: unknown): RedactionRule | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const name = readKey(key);
  return name && isSecretText(String(value), name.before, name.rule) ? name.rule : undefined;
}

/** 안쪽 칸이 바깥 칸의 이름을 이어받는 자리: `{"비밀번호": {"값": "…"}}`, `{"비밀번호": ["…"]}` */
const VALUE_NAME = /^(?:값|현재|기존|이전|새|신규|임시|초기|value|current|old|new|previous|plain|raw|text)$/i;

/** 안쪽 칸을 판정할 이름. 배열의 원소는 name 이 없다. */
export function innerKey(key: string | undefined, name?: string): string | undefined {
  const inherits = key !== undefined && (name === undefined || VALUE_NAME.test(name)) && KEY.test(key);
  return inherits ? key : name;
}

interface Value {
  start: number;
  end: number;
  /** 뒤따르는 글이 시작하는 자리 */
  next: number;
  isQuoted: boolean;
}

function endBeforeEscapes(text: string, from: number, at: number): { end: number; next: number } {
  let end = at;
  while (end > from && at - end < MAX_ESCAPES && text.charAt(end - 1) === '\\') end -= 1;
  return { end, next: end };
}

/** 따옴표로 싼 값의 끝. 같은 깊이로 이스케이프한 따옴표, 바깥 글의 따옴표, 줄 끝 가운데 먼저 오는 자리다. */
function quotedEnd(text: string, from: number, depth: number, quote: string): { end: number; next: number } {
  QUOTE_OR_LINE_END.lastIndex = from;
  for (let found = QUOTE_OR_LINE_END.exec(text); found; found = QUOTE_OR_LINE_END.exec(text)) {
    const at = found.index;
    if (!/["']/.test(found[0])) return { end: at, next: at };
    if (found[0] === '"' && quote === "'") {
      OUTER_END.lastIndex = at;
      CLOSED_LATER.lastIndex = at;
      if (OUTER_END.test(text) && !CLOSED_LATER.test(text)) return endBeforeEscapes(text, from, at);
    }
    if (found[0] !== quote) continue;
    let escapes = 0;
    while (escapes < MAX_ESCAPES && at - escapes > from && text.charAt(at - escapes - 1) === '\\') escapes += 1;
    // 겹 JSON 에서 역슬래시의 수가 안쪽 깊이와 맞지 않는 따옴표는 바깥 글을 닫는다.
    OUTER_CLOSED.lastIndex = at;
    if (escapes < depth || ((escapes + 1) % (depth + 1) !== 0 && OUTER_CLOSED.test(text))) return { end: at - escapes, next: at - escapes };
    if (escapes % (2 * depth + 2) === depth) return { end: at - depth, next: at + 1 };
  }
  return { end: text.length, next: text.length };
}

function readValue(text: string, at: number): Value | undefined {
  if (text.startsWith('[REDACTED:', at)) return undefined;
  OPENER.lastIndex = at;
  const [opener, escapes = '', quote = ''] = OPENER.exec(text) ?? [];
  if (opener !== undefined) return { start: at + opener.length, ...quotedEnd(text, at + opener.length, escapes.length, quote), isQuoted: true };
  const isBacktick = text.charAt(at) === '`';
  const start = isBacktick ? at + 1 : at;
  BARE_VALUE.lastIndex = start;
  const end = start + (BARE_VALUE.exec(text)?.[0].length ?? 0);
  return end === start ? undefined : { start, end, next: end, isQuoted: isBacktick && text.charAt(end) === '`' };
}

/** 배열에서 다음 원소가 시작하는 자리와 깊이. 배열이 끝나면 undefined. */
function nextItem(text: string, from: number, depth: number): { at: number; depth: number } | undefined {
  let [at, level, isSeparated] = [from, depth, depth === 0];
  while (at - from < MAX_BETWEEN) {
    BETWEEN_ITEMS.lastIndex = at;
    const piece = BETWEEN_ITEMS.exec(text)?.[0];
    if (piece === undefined) return isSeparated ? { at, depth: level } : undefined;
    if (piece === '[') level += 1;
    if (piece === ']') level -= 1;
    if (level === 0) return undefined;
    isSeparated = piece === ',' || (isSeparated && !piece.startsWith('[REDACTED:'));
    at += piece.length;
  }
  return undefined;
}

/** 칸의 값. 배열이면 원소를 차례로 준다. */
function* readValues(text: string, from: number): Generator<Value> {
  const isList = text.charAt(from) === '[' && !text.startsWith('[REDACTED:', from);
  for (let item = isList ? nextItem(text, from, 0) : { at: from, depth: 0 }; item;) {
    const value = readValue(text, item.at);
    if (!value) return;
    yield value;
    const next = value.isQuoted && text.charAt(value.next) === '`' ? value.next + 1 : value.next;
    item = isList ? nextItem(text, next, item.depth) : undefined;
  }
}

/** 따옴표 없는 값이 변수, 호출, 설명이 아니라 비밀인지 */
function isSecretBare(text: string, found: RegExpExecArray, { start, end }: Value, rule: RedactionRule): boolean {
  const value = text.slice(start, end);
  if (BEYOND_ASCII.test(value) || !isPasswordLike(value) || !/\d/.test(value)) return false;
  if (VARIABLE_OR_CALL.test(value) && (value.includes('(') || NAME_IN_VALUE.test(value))) return false;
  const [, name = '', keyQuote = '', , separator = ''] = found;
  const head = text.slice(found.index, start);
  const assigned = Object.assign([head, name, '', keyQuote, separator], { index: found.index, input: text });
  return !isPlainInSentence(value, true) && !isPlainValue(text, assigned as unknown as RegExpExecArray, value, rule);
}

interface MaskedValue { start: number; end: number; rule: RedactionRule; quote: string }

/** 겹친 구간을 하나로 합쳐 앞에서부터 준다. */
function joinOverlaps(values: MaskedValue[]): MaskedValue[] {
  const joined: MaskedValue[] = [];
  for (const value of values.sort((left, right) => left.start - right.start)) {
    const last = joined.at(-1);
    if (last && value.start < last.end) last.end = Math.max(last.end, value.end);
    else joined.push(value);
  }
  return joined;
}

/** 글에 적은 칸의 값을 가린다. 따옴표 없는 숫자는 가린 뒤에도 JSON 으로 읽히게 표식을 따옴표로 싼다. */
export function redactKoreanFields(text: string, mark: Mark): string {
  const masked: MaskedValue[] = [];
  const seen = new Set<string>(); // 겹친 배열의 원소를 이름마다 한 번만 읽는다
  FIELD.lastIndex = 0;
  for (let found = FIELD.exec(text); found; found = FIELD.exec(text)) {
    const from = found.index + found[0].length;
    const rule = koreanRule(found[1] ?? '');
    const before = text.slice(Math.max(0, found.index - 16), found.index);
    for (const value of readValues(text, from)) {
      const item = `${rule}:${value.start}`;
      if (seen.has(item)) break;
      seen.add(item);
      const written = text.slice(value.start, value.end);
      const isNumber = !value.isQuoted && NUMBER.test(written);
      const isSecret = value.isQuoted || isNumber ? isSecretText(written, before, rule) : isSecretBare(text, found, value, rule);
      if (isSecret) masked.push({ start: value.start, end: value.end, rule, quote: isNumber ? found[2] ?? '' : '' });
    }
    FIELD.lastIndex = from; // 그대로 둔 값의 안쪽도 이어서 본다
  }
  let [result, done] = ['', 0];
  for (const { start, end, rule, quote } of joinOverlaps(masked)) {
    result += `${text.slice(done, start)}${quote}${mark({ rule, value: text.slice(start, end), around: quote })}${quote}`;
    done = end;
  }
  return result + text.slice(done);
}
