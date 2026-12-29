/**
 * 이름이 붙은 값 가운데 비밀이 아닌 글을 가려내는 판정.
 *
 * 타입, 참조, 코드, 개수처럼 값 자리에 와도 그대로 두는 형태는 여기에만 더한다.
 */
import type { RedactionRule } from './types.js';

/** 예외인 값은 안쪽을 다시 훑으므로, 한 번에 읽는 길이를 막아 입력 길이에 비례하게 둔다. */
export const MAX_JUDGED_VALUE = 1_000;
/** 비밀 이름의 값이 아니라 다음 이름인 자리: `credentials:` 아래 들여 쓴 줄의 `password:` */
export const NESTED_NAME = /^["']?[A-Za-z][A-Za-z_.-]{0,60}\d{0,2}["']?:$/;
const NESTED_SECRET_NAME =
  /^\{?["']?(?:api[_-]?key|token|password|passwd|passphrase|pwd|credentials?|secret|(?:secret|access|private)[_-]?key)["']?(?::|=>?)/i;
/** 이름이 비밀 이름으로 끝나는 자리: `x-api-key:`, `clientSecret:` */
const ENDS_WITH_SECRET_NAME =
  /(?:api[_-]?key|token|password|passwd|passphrase|pwd|credentials?|secret|(?:access|private|encryption|signing|master)[_-]?key|authorization|bearer)\d{0,3}["']?(?::|=>?)$/i;
const WHOLE_SECRET_NAME =
  /^(?:[a-z0-9]{1,20}[_-]){0,3}(?:api[_-]?key|token|password|passwd|passphrase|pwd|credentials?|secret|(?:access|private)[_-]?key|authorization|bearer)$/i;
export const INDENTED = /\n[ \t]+$/;
/** 값 자리에 오지만 비밀이 아닌 낱말: 타입, 리터럴, 예약어, 알고리즘 이름 */
export const PLAIN_WORD =
  /^(?:string|number|values?|api|boolean|bool|str|int|any|unknown|object|null|undefined|none|nil|true|false|void|never|await|new|async|function|required|optional|bcrypt|scrypt|jwt|totp|oauth(?:[-_]?[12](?:\.\d)?)?|(?:hs|rs|es|ps|sha|hmac)[-_]?(?:1|2|3|224|256|384|512)?|aes[-_]?(?:128|192|256)?|md[45]?|base(?:16|32|36|58|62|64)?|utf[-_]?(?:8|16|32)?|argon2?(?:id|i|d)?|pbkdf2?|rsa[-_]?(?:1024|2048|3072|4096)?|ed(?:25519|448)?)$/i;
/** `$DB_PASS` 처럼 이름으로 읽히는 참조. 숫자가 셋 이상 이어지면 이름으로 보지 않는다. */
const VARIABLE_REFERENCE = /^\$(?:(?!\w*\d{3})[A-Z_][A-Z0-9_]*|\{[A-Za-z_][\w.]*(?::?-)?\}|\{\{[^{}]*\}\}|\([^()]*\))$|^\*{3,}$/;
const PLACEHOLDER = /^\{\{[^{}]*\}\}$|^<[^<>\n]{1,60}>$/;
/** 환경 변수를 이름으로 읽는 글: `process.env.API_KEY`, `os.environ["DB_PASSWORD"]` */
const ENV_LOOKUP =
  /^(?:(?:process\.env|import\.meta\.env|env)\.[A-Z][A-Z0-9_]*|(?:process\.env|import\.meta\.env|os\.environ|env)\[(["'])[A-Z][A-Z0-9_]*\1\]|os\.(?:getenv|environ\.get)\((["'])[A-Z][A-Z0-9_]*\2\)?)[)\]}!?.]{0,4}$/;
/** 이름에 대소문자 마디나 점이 있는 호출, 또는 인자 없는 호출의 머리. 숫자는 `sha256`, `base64` 같은 이름에만 온다. */
const CALL_HEAD = /^(?:[a-z_$][\w$]*(?:[A-Z]|\.)[\w$.]*\(|[A-Za-z_$][\w$.]*\(\))/;
const CALL_NAME = /^(?:[A-Za-z_$.]|(?<=base|sha|md|utf|b|v)\d{1,3})+\(/i;
const GENERIC_HEAD = /^[A-Z][A-Za-z]*</;
/** 코드 조각만으로 된 글: 이름, 수, 따옴표 글, 괄호와 연산 기호 */
const CODE_TOKENS = /^(?:[A-Za-z_$][\w$]*(?![\w$])|\d+(?![\w$])|"[^"]*(?:"|$)|'[^']*(?:'|$)|`[^`]*(?:`|$)|[()[\]{}.:?!|&=+<>*/\\-])*$/;
const MEMBER_REFERENCE = /^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*){0,6}\??\.[\w$]*(?:password|passwd|token|secret|key|authorization)$/i;
const PUNCTUATION_ONLY = /^(?:[-*#|>.=]{1,3}[}\])]{0,2}|\$?[[{(]{1,3}[\]})]*)$/;
const OBJECT_LITERAL = /^\{["']?[\w$]{1,60}["']?:/;
const OPENED_OBJECT = /^\{["']?[\w$]{1,60}["']?:(?:$|["']?\[REDACTED:)/;
/** 이름과 타입만 적은 자리: `token: Promise<string>` */
const TYPE_ANNOTATION =
  /^(?:Promise|Map|Set|Array|ReadonlyArray|Record|Partial|Readonly|Optional|List|Dict)<(?:string|number|boolean|unknown|any|void|null|undefined|object|Buffer|Date|str|int|[<>[\]|])*[)}]*$/;
/** 비밀 이름을 붙인 인자 하나만 받는 호출. 인자의 값은 안쪽에서 따로 가린다. */
const NAMED_ARGUMENT_CALL = /^[A-Za-z_$.]{1,60}\((?:password|passwd|token|secret|api_?key)=(["'])[^"'\s]{1,200}\1\)+$/i;

const CONTEXT_LOOKBACK = 200;
const DECLARATION = /(?:^|[^\w$-])(?:const|let|var|return)\s(?:\s*[\w$]{0,40}|[^;]*[{(,]\s*[\w$]{0,40})$/;
const CALL_ARGUMENT = /[\w$]\((?:[^()]*,)?\s*[\w$]{0,40}$/;
const MEMBER_TARGET = /[\w$]\.[\w$]{0,40}$/;
const REQUEST_MEMBER = /^(?:req|request|this|self|ctx|context|props|params|args|options|opts|body)\??\./;
const HANGUL_ONLY = /^[가-힣ㄱ-ㅎㅏ-ㅣ.,!?()~]+$/;
/** `/etc/app`, `~/keys`, `C:\work` */
export const ROOTED_PATH = /^(?:~|\.{1,2}|[A-Za-z]:)?[/\\][\w.\\/-]*$/;
export const RELATIVE_PATH = /^[\w.-]+(?:[/\\][\w.-]+)+$/;
const COUNT_WORD =
  /(?:^|[^a-z])(?:max|min|next|prev|last|num|total|used|per|input|output|prompt|completion|context|cached|pad|eos|bos|unk|sep|stop|start|end)[_-]?$/;
export const FILE_OR_NAME = /\.[a-z]{1,5}$|^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$|^#|^[A-Z]+-\d+$/;

/** `max_token`, `nextToken` 처럼 개수나 자리를 뜻하는 이름의 앞부분인지. `admin_` 은 `min` 으로 읽지 않는다. */
export function isCountPrefix(before: string): boolean {
  return COUNT_WORD.test(before.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase());
}

export function isVariable(value: string): boolean {
  return value === '' || VARIABLE_REFERENCE.test(value);
}

export function isReference(value: string): boolean {
  return isVariable(value) || PLACEHOLDER.test(value);
}

function count(value: string, character: string): number {
  return value.split(character).length - 1;
}

/**
 * 호출이나 제네릭 타입인지. 값은 공백이나 쉼표에서 잘려 오므로 괄호가 안 닫혔으면 잘린 자리를 함께 본다.
 * @param after 값 바로 뒤 글
 */
function isCallOrType(value: string, separator: string, after: string): boolean {
  const next = after.charAt(0);
  const compact = separator === '=';
  const isCall = CALL_HEAD.test(value) && CALL_NAME.test(value);
  if (!isCall && (compact || !GENERIC_HEAD.test(value))) return false;
  if (!CODE_TOKENS.test(value)) return false;
  const closed = isCall ? count(value, '(') <= count(value, ')') : count(value, '<') <= count(value, '>');
  if (closed) return /[)>][^\w$]*$/.test(value);
  if (!isCall && !after.includes('>')) return false;
  if (next === ',') return true;
  return !compact && (next === ' ' || /[([{]$/.test(value));
}

function withoutClosers(value: string): string {
  return value.replace(/[)\]}?|>.:`'"]{1,8}$/, '');
}

/** 어디에 적혀도 비밀이 아닌 글: 변수 참조, 타입과 예약어, 문장 부호, 한글 */
export function isPlainLiteral(value: string): boolean {
  return isVariable(value)
    || PLAIN_WORD.test(withoutClosers(value))
    || ENV_LOOKUP.test(value)
    || PUNCTUATION_ONLY.test(value)
    || HANGUL_ONLY.test(value);
}

/**
 * 이름과 값이 코드 안에 있는지. `이름=값` 만 있는 설정 줄은 코드로 보지 않는다.
 * @param before 이름 앞의 같은 줄 글
 * @param after 값 바로 뒤 글
 */
function isInCode(before: string, separator: string, value: string, after: string): boolean {
  if (DECLARATION.test(before) || CALL_ARGUMENT.test(before)) return true;
  if (!/\s$/.test(separator)) return false;
  return separator.includes(':=')
    || (MEMBER_TARGET.test(before) && (/^;\s*(?:\n|$)/.test(after) || REQUEST_MEMBER.test(value)));
}

export function hasMixedCharacters(value: string): boolean {
  return /[A-Za-z]/.test(value) && (/\d/.test(value) || /[!@#$%^&*+=?~](?=.)/.test(value));
}

export function looksLikePassword(value: string): boolean {
  return /^\S{4,}$/.test(value) && !isReference(value) && !value.startsWith('[REDACTED:')
    && (value.length >= 8 || hasMixedCharacters(value));
}

/** 비교식 `token==other`, `token==0` 과 가르려고, 숫자가 든 네 글자 이상의 값만 값으로 본다. */
function isComparison(separator: string, value: string): boolean {
  if (!/==|=>/.test(separator)) return false;
  const operand = withoutClosers(value);
  return operand.length < 4 || !/\d/.test(operand) || /[()[\]{}]/.test(operand);
}

function isTokenCount(before: string, value: string): boolean {
  if (isCountPrefix(before)) {
    return /^\d{1,7}(?:\.\d{1,4})?[)\]};]?$/.test(value) || (!before.endsWith('-') && /^[a-z]{1,10}[)\]};]?$/.test(value));
  }
  return /[A-Za-z]_?$/.test(before) && !/(?:access|auth)[_-]?$/i.test(before) && /^\d{1,3}[)\]};]?$/.test(value);
}

/** `startsWith("password:")` 처럼 이름만 든 글의 닫는 따옴표인지 */
export function closesNameLiteral(text: string, nameStart: number, valueStart: number): boolean {
  const quote = text.charAt(valueStart);
  const opened = text.slice(Math.max(0, nameStart - 40), nameStart).replace(/\w+$/, '');
  return /["']/.test(quote) && opened.endsWith(quote) && /^[)\]]/.test(text.slice(valueStart + 1, valueStart + 2));
}

/** 같은 줄이나 들여 쓴 다음 줄에 이어지는 이름인지. 그 이름의 값은 이어서 따로 본다. */
function isNestedName(separator: string, value: string, after: string): boolean {
  if (INDENTED.test(separator)) {
    if (NESTED_NAME.test(`${value}:`)) return /^[ \t]{0,8}[:=]/.test(after);
    // 이름 뒤에는 같은 줄의 값이나, 같은 깊이 이상으로 들여 쓴 다음 줄이 온다.
    const indent = separator.slice(separator.lastIndexOf('\n') + 1);
    return NESTED_NAME.test(value) && (/^[ \t]+\S/.test(after) || after.replace(/^[ \t]*\r?/, '').startsWith(`\n${indent}`));
  }
  if (WHOLE_SECRET_NAME.test(value)) return /^[ \t]{1,8}(?::|=(?!=))[ \t]*\S/.test(after);
  return ENDS_WITH_SECRET_NAME.test(value) && NESTED_NAME.test(value.replace(/=>?$/, ':')) && /^[ \t]+\S/.test(after);
}

/** 명령의 값 자리에 온 `api-key:` 처럼, 값이 아니라 다음 이름인지 */
export function isSecretNameLabel(value: string): boolean {
  return /[:=]$/.test(value) && WHOLE_SECRET_NAME.test(value.slice(0, -1));
}

/** 묶음의 여는 자리인지. 묶음 안의 값은 이어서 따로 본다. */
function isOpenedObject(value: string, keyQuote: string | undefined): boolean {
  return OPENED_OBJECT.test(value) || (OBJECT_LITERAL.test(value) && (keyQuote !== undefined || NESTED_SECRET_NAME.test(value)));
}

/** 따옴표 없는 값이 이름, 비교, 코드, 개수처럼 비밀이 아닌 글인지 */
export function isPlainValue(text: string, found: RegExpExecArray, value: string, rule: RedactionRule): boolean {
  if (value.length >= MAX_JUDGED_VALUE) return false;
  const [head, , , keyQuote, separator = ''] = found;
  const end = found.index + head.length + value.length;
  const after = text.slice(end, end + 80);
  if (isPlainLiteral(value) || isOpenedObject(value, keyQuote) || isNestedName(separator, value, after)) return true;
  if (/:\s*$/.test(separator) && TYPE_ANNOTATION.test(value)) return true;
  if (NAMED_ARGUMENT_CALL.test(value)) return true;
  const line = text.slice(Math.max(0, found.index - CONTEXT_LOOKBACK), found.index);
  const before = line.slice(line.lastIndexOf('\n') + 1);
  if (rule === 'TOKEN' && isTokenCount(before.slice(-16), value)) return true;
  if (/(?:==|=>)\s+$/.test(separator)) return true;
  if (!isInCode(before, separator, value, after)) return false;
  return isComparison(separator, value)
    || MEMBER_REFERENCE.test(withoutClosers(value))
    || isCallOrType(value, separator, after);
}
