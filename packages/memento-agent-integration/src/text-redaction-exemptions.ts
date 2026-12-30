/**
 * 이름이 붙은 값 가운데 비밀이 아닌 글을 가려내는 판정.
 *
 * 타입, 참조, 코드, 개수처럼 값 자리에 와도 그대로 두는 형태는 여기에만 더한다.
 */
import { withoutRareSpaces } from './next-names.js';
import type { RedactionRule } from './types.js';

/** 예외인 값은 안쪽을 다시 훑으므로, 한 번에 읽는 길이를 막아 입력 길이에 비례하게 둔다. */
export const MAX_JUDGED_VALUE = 1_000;
/** 비밀 이름의 값이 아니라 다음 이름인 자리: `credentials:` 아래 들여 쓴 줄의 `password:` */
export const NESTED_NAME = /^["']?(?:[a-z][A-Za-z_-]{0,40}|(?:[a-z][A-Za-z_-]{0,40}\.){1,4}(?:[a-z][A-Za-z]{0,20}[_-]?)?(?:[Kk]ey|[Tt]oken|[Pp]assword|[Ss]ecret|authorization)|[A-Z][A-Z_.-]{0,60}|(?:[A-Z][a-z]{1,20}-?){0,3}(?:Key|Token|Password|Secret|Authorization|Bearer))["']?:$/;
const NESTED_SECRET_NAME =
  /^\{?["']?(?:api[_-]?key|token|password|passwd|passphrase|pwd|credentials?|secret|(?:secret|access|private)[_-]?key)["']?(?::|=>?)/i;
/** 이름이 비밀 이름으로 끝나는 자리: `x-api-key:`, `clientSecret:` */
const ENDS_WITH_SECRET_NAME =
  /(?:api[_-]?key|token|password|passwd|passphrase|pwd|credentials?|secret|(?:access|private|encryption|signing|master)[_-]?key|authorization|bearer)\d{0,3}["']?(?::|=>?)$/i;
const WHOLE_SECRET_NAME =
  /^(?:[a-z]{1,20}[_-]){0,3}(?:api[_-]?key|token|password|passwd|passphrase|pwd|credentials?|secret|(?:access|private)[_-]?key|authorization|bearer)$/i;
export const INDENTED = /\n[ \t]+$/;
/** 값 자리에 오지만 비밀이 아닌 낱말: 타입, 리터럴, 예약어, 알고리즘 이름 */
export const PLAIN_WORD =
  /^(?:string|number|api|boolean|bool|str|int|any|unknown|object|null|undefined|none|nil|true|false|void|never|await|new|async|function|required|optional|bcrypt|scrypt|jwt|totp|oauth(?:[-_]?[12](?:\.\d)?)?|(?:hs|rs|es|ps|sha|hmac)[-_]?(?:1|2|3|224|256|384|512)?|aes[-_]?(?:128|192|256)?|md[45]?|base(?:16|32|36|58|62|64)?|utf[-_]?(?:8|16|32)?|argon2?(?:id|i|d)?|pbkdf2?|rsa[-_]?(?:1024|2048|3072|4096)?|ed(?:25519|448)?)$/i;
/** `$DB_PASS` 처럼 이름으로 읽히는 참조. 숫자가 셋 이상 이어지면 이름으로 보지 않는다. */
const VARIABLE_REFERENCE = /^\$(?:(?!\w*\d{3})[A-Z_][A-Z0-9_]*|\{[A-Za-z_][\w.]*(?::?-)?\}|\{\{[^{}]*\}\}|\([^()]*\))$|^\*{3,}$/;
/** 값 자리에 적은 참조. 이름이 비밀을 가리키거나 마디로 나뉜 것만 참조로 읽는다. */
const ASSIGNED_REFERENCE =
  /^\$(?:(?=\w*(?:_|PASS|PWD|PW|TOKEN|SECRET|KEY|CRED))(?!\w*\d{3})[A-Z_][A-Z0-9_]*|\{[A-Za-z_][\w.]*(?::?-)?\}|\{\{\s{0,3}(?:secrets|env|vars|inputs|github|steps|needs|matrix)\.[A-Za-z_][\w.-]{0,80}\s{0,3}\}\})$|^\*{3,}$/;
/** 비밀을 꺼내는 명령. 인자는 선택 항목, 경로, 변수, 이름이 붙은 값만 받는다. */
const SECRET_COMMAND =
  /^\$\((?:cat|pass|op|vault|gcloud|aws|kubectl|security|printenv|gh|az|bw|doppler|sops|secret-tool)(?:\s{1,3}(?:-{1,2}[a-z][a-z-]{0,30}(?:=[a-z][a-z_./:-]{0,80})?|\$\{?[A-Z_]{1,40}\}?|[a-z_~./][a-z_./:~-]{0,120}|[A-Z]+(?:_[A-Z]+)+|(?:password|token|secret|key)=[^\s"'()]{1,200})){0,12}\)$/;
/** 뜻이 정해진 이름 속 숫자 */
const NUMBERED_TERM = /(?:base|sha|md|utf|oauth|aes)[-_]?\d{1,3}(?!\d)/gi;
const KNOWN_TYPE = /^(?:Promise|Map|Set|Array|ReadonlyArray|Record|Partial|Readonly|Optional|List|Dict|Buffer|Date|Object|JSON|Math|Number|String|Boolean|Bearer|Uint|REDACTED)$/;
const UPPER_NAME = /^(?!\w*\d{3})[A-Z][A-Z0-9_]*$/;
const PLACEHOLDER = /^\{\{[^{}]*\}\}$|^<[^<>\n]{1,60}>$/;
/** 환경 변수를 이름으로 읽는 글: `process.env.API_KEY`, `os.environ["DB_PASSWORD"]` */
const ENV_LOOKUP =
  /^(?:(?:process\.env|import\.meta\.env|env)\.(?!\w*\d{3})[A-Z][A-Z0-9_]*|(?:process\.env|import\.meta\.env|os\.environ|env)\[(["'])(?!\w*\d{3})[A-Z][A-Z0-9_]*\1\]|os\.(?:getenv|environ\.get)\((["'])(?!\w*\d{3})[A-Z][A-Z0-9_]*\2\)?)[)\]}!?.]{0,4}$/;
/** 이름에 대소문자 마디나 점이 있는 호출, 또는 인자 없는 호출의 머리. 숫자는 `sha256`, `base64` 같은 이름에만 온다. */
const CALL_HEAD = /^(?:[a-z_$][\w$]*(?:[A-Z]|\.)[\w$.]*\(|[A-Za-z_$][\w$.]*\(\))/;
const CALL_NAME = /^(?:[A-Za-z_$.]|(?<=base|sha|md|utf|b|v)\d{1,3})+\(/i;
/** 코드 조각만으로 된 글: 이름, 수, 따옴표 글, 괄호와 연산 기호 */
const CODE_TOKENS = /^(?:[A-Za-z_$][\w$]*(?![\w$])|\d+(?![\w$])|"[^"]*(?:"|$)|'[^']*(?:'|$)|`[^`]*(?:`|$)|[()[\]{}.:?!|&=+<>*/\\-])*$/;
const MEMBER_REFERENCE = /^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*){0,6}\??\.[\w$]*(?:password|passwd|token|secret|key|authorization)$/i;
const KNOWN_TEXT =
  /^(?:|[A-Z]+(?:_[A-Z]+)+|(?:[A-Za-z]{1,20}[_-]){0,4}[a-z]{0,20}(?:[Pp]assword|[Pp]asswd|[Tt]oken|[Ss]ecret|[Kk]ey|[Cc]redentials?|[Aa]uthorization)|hex|binary|latin1|base64(?:url)?|(?:utf|UTF)-?8|(?:sha|SHA)-?(?:1|256|384|512)|md5)$/;
const PUNCTUATION_ONLY = /^(?:[-*#|>.=]{1,3}[}\])]{0,2}|\$?[[{(]{1,3}[\]})]*)$/;
const OBJECT_LITERAL = /^\{["']?[\w$]{1,60}["']?:/;
const OPENED_OBJECT = /^\{["']?[\w$]{1,60}["']?:(?:$|["']?\[REDACTED:[A-Z_]+\])/;
/** 닫은 묶음이나 묶음 안의 따옴표 글 바로 뒤에 다른 글이 붙은 자리. 닫은 묶음 뒤에는 닫는 기호와 마침표만 온다. */
const GLUED_TO_OBJECT = /\}(?![)\]}>"'`\\.]{0,8}$)|:\]+(?!\]|(?:\\n|[)\]}>"'`\\.]){0,8}$)|:(?:"[^"]*"|'[^']*')(?!$|[\s,}\]]|(?:\\{1,4}["'nrt]|[)\]}"'`]){1,8}(?:$|[\s,;]))|\[REDACTED:[A-Z_]+\][^\s,;)}\]"'`\\.]/;
const NESTED_OBJECT = /^\{["']?[\w$]{1,60}["']?:[{[]/;
/** 이름과 타입만 적은 자리: `token: Promise<string>` */
const TYPE_ANNOTATION =
  /^(?:Promise|Map|Set|Array|ReadonlyArray|Record|Partial|Readonly|Optional|List|Dict)<(?:string|number|boolean|unknown|any|void|null|undefined|object|Buffer|Date|str|int|[<>[\]|])*[)}]*$/;
/** 비밀 이름을 붙인 인자 하나만 받는 호출. 인자의 값은 안쪽에서 따로 가린다. */
const NAMED_ARGUMENT_CALL = /^[a-z_$][A-Za-z_$.]{0,60}\((?:password|passwd|token|secret|api_?key)=(["'])[^"'\s]{1,200}\1\)+$/i;

const CONTEXT_LOOKBACK = 200;
const DECLARATION = /(?:^|[^\w$-])(?:const|let|var|return)\s(?:\s*[\w$]{0,40}|[^;]*[{(,]\s*[\w$]{0,40})$/;
const CALL_ARGUMENT = /[\w$]\((?:[^()]*,)?\s*[\w$]{0,40}$/;
const MEMBER_TARGET = /[\w$]\.[\w$]{0,40}$/;
const REQUEST_MEMBER = /^(?:req|request|this|self|ctx|context|props|params|args|options|opts|body)\??\./;
const HANGUL_ONLY = /^[가-힣ㄱ-ㅎㅏ-ㅣ.,!?()~]+$/;
/** `password: 없음` 처럼 값 대신 상태나 종류를 적은 한글. `=` 뒤의 한글은 값으로 본다. */
const HANGUL_STATE = /^(?:없음|있음|필수|선택|생략|미정|미설정|문자열|숫자|비밀번호|토큰|시크릿)[.,!?)]{0,2}$/;
/** `/etc/app`, `~/keys`, `C:\work` */
const ROOTED_PATH = /^(?:~|\.{1,2}|[A-Za-z]:)?[/\\][\w.\\/-]*$/;
const RELATIVE_PATH = /^[\w.-]+(?:[/\\][\w.-]+)+$/;
const FILE_EXTENSION = /\.(?:[cm]?[jt]sx?|json|md|ya?ml|html?|css|py|sh|txt|log|xml|csv|png|jpe?g|svg|pdf|sql|toml)$/;
/** 마디가 낱말로만 된 주소: `https://example.test/reset`. 질의나 긴 무작위 글이 든 주소는 아니다. */
const PLAIN_URL = /^https?:\/\/[a-z0-9.-]{1,100}(?::\d{1,5})?(?:\/[a-z_.-]{0,40}\d{0,3}){0,10}$/;
const COUNT_WORD =
  /(?:^|[^a-z])(?:max|min|next|prev|last|num|total|used|per|input|output|prompt|completion|context|cached|pad|eos|bos|unk|sep|stop|start|end)[_-]?$/;
const FILE_OR_NAME = /\.[a-z]{1,5}$|^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$|^#|^[A-Z]+-\d+$/;

/**
 * 식별자 안의 `password=값`, `token: 값`. `user:password:reset` 처럼 `:` 로 마디를 잇는 식별자가 있어,
 * 빈칸 없는 `:` 뒤는 영문과 숫자가 섞인 긴 글만 본다. `cache_key:1` 이 있어 key 는 보지 않는다.
 */
const NAMED_SECRET =
  /(?:api[_-]?key|token|password|passwd|pwd|secret|credentials?|authorization)(?:\s*=\s*\S|\s*:\s+\S|\s*:(?=[^\s:/]{0,200}\d)(?=[^\s:/]{0,200}[A-Za-z])[^\s:/]{8})/i;
/** 비밀이 아니라 비밀을 둔 자리를 가리키는 자원 이름 */
const RESOURCE_NAME = /^arn:aws[a-z-]{0,10}:secretsmanager:[a-z0-9-]{0,30}:\d{0,12}:secret:[\w/+.@-]{1,512}$/;
/** 문서에서 명령을 싼 백틱의 닫는 쪽 */
export const CLOSING_BACKTICK = /`[)}\].,:;]{0,3}$/;
/** 명령이 아니라 선택 항목을 설명하는 글에서 `--password` 뒤에 오는 낱말 */
const FLAG_PROSE =
  /^(?:options?|flags?|arguments?|args?|parameters?|params?|values?|is|are|was|and|or|for|to|with|if|in|on|must|should|can|from|as|when|will|not)[.,:;)]?$/i;
/** 비밀번호가 아니라 그 처리 방법이나 길이를 말하는 낱말 */
const PASSWORD_PROPERTY = /^(?:sha|md\d|base\d|bcrypt|scrypt|argon|pbkdf|aes|rsa|utf|hmac)|^\d+-?[a-z]+$/i;

/** 식별자에 이름을 붙인 값이 들었는지 */
export function hasNamedSecret(identifier: string): boolean {
  return NAMED_SECRET.test(identifier) && !RESOURCE_NAME.test(identifier);
}

/** `max_token`, `nextToken` 처럼 개수나 자리를 뜻하는 이름의 앞부분인지. `admin_` 은 `min` 으로 읽지 않는다. */
export function isCountPrefix(before: string): boolean {
  return COUNT_WORD.test(before.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase());
}

/**
 * 글자 값으로 보이는 낱말이 들었는지. 숫자가 섞인 낱말, 대문자로 시작하는 이은 낱말, 이름에 쓰지 않는 글자를 글자 값으로 본다.
 * 이름 붙은 값의 예외는 모두 이 판정을 먼저 거친다.
 */
export function hasLiteralWord(value: string): boolean {
  const known = value.replace(/\[REDACTED:[A-Z_]+\]/g, '').replace(NUMBERED_TERM, '');
  if (/[@#%^~]|![\w$]*\d|\w!(?!=)\w/.test(known)) return true;
  return (known.match(/[A-Za-z0-9_$]+/g) ?? []).some((word) => {
    const name = word.replace(/^\$/, '');
    if (/^\d{0,3}$/.test(name) || UPPER_NAME.test(name) || KNOWN_TYPE.test(name)) return false;
    return /\d/.test(name) || /^[A-Z]/.test(name);
  });
}

/** 이름 붙은 값 자리에 온 참조인지. 작은따옴표 안에서는 변수가 풀리지 않으므로 부르는 쪽이 가른다. */
export function isAssignedReference(value: string): boolean {
  return value === '' || SECRET_COMMAND.test(value) || (ASSIGNED_REFERENCE.test(value) && !hasLiteralWord(value));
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

/** 호출에 적은 따옴표 글이 모두 이름이나 형식인지: `getSecret("DB_PASSWORD")`, `digest("hex")` */
function namesOnlyKnownText(value: string): boolean {
  return (value.match(/"[^"]*"?|'[^']*'?|`[^`]*`?/g) ?? []).every((quoted) => KNOWN_TEXT.test(quoted.slice(1).replace(/["'`]$/, '')));
}

/**
 * 호출인지. 값은 공백이나 쉼표에서 잘려 오므로 괄호가 안 닫혔으면 잘린 자리를 함께 본다.
 * @param after 값 바로 뒤 글
 */
function isCall(value: string, separator: string, after: string): boolean {
  const next = after.charAt(0);
  const compact = separator === '=';
  if (!CALL_HEAD.test(value) || !CALL_NAME.test(value)) return false;
  if (!CODE_TOKENS.test(value) || !namesOnlyKnownText(value)) return false;
  if (count(value, '(') <= count(value, ')')) return /\)[^\w$]*$/.test(value);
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

/** `E2E_PASS=1`, `"pass": "approved"`, `"pass": "tests/a.spec.ts"` 처럼 시험이나 검사의 결과를 적은 글인지 */
export function isCheckResult(value: string): boolean {
  return (FILE_EXTENSION.test(value) && (RELATIVE_PATH.test(value) || ROOTED_PATH.test(value))) || /^(?:\d{1,3}|yes|no|ok|pass|passed|fail|failed|failure|success|successful|approved|rejected|skipped|pending|done|complete|completed|error)$/i.test(value);
}

/** 문장에서 값을 담은 변수의 이름을 말하는 글인지: `process.env.DB_PASSWORD`, `config.password` */
export function isNamedHolder(value: string): boolean {
  return ENV_LOOKUP.test(value)
    || (/^(?:config|settings|options|opts|props|env|user|body|req\.body|request\.body|this|self|ctx|context|params|args)\./.test(value)
      && MEMBER_REFERENCE.test(value) && !hasLiteralWord(value));
}

/** 앞뒤의 문장 부호 말고는 표식뿐인 글인지 */
export function isAlreadyMasked(value: string): boolean {
  return /^[=>]{0,2}(?:\\{0,4}["']){0,3}(?:Bearer\s+)?\[REDACTED:[A-Z_]+\][)}\]"':\\]*$/.test(value);
}

/** 가린 자리의 표식이나 `***` 에 구분 기호만 붙은 글인지. 두 번 가려도 결과가 같다. */
export function isMarkOnly(value: string): boolean {
  return /^(?:\[REDACTED:[A-Z_]+\]|\*)[,;/|()[\]{}.*&="'`\\]*$/.test(value);
}

/** 문장 규칙이 한 낱말로 읽는 글인지 */
export function isAsciiWord(value: string | undefined): value is string {
  return value !== undefined && /^[^\s"'`가-힣]+$/.test(value);
}

/** 이름 붙은 값 자리에서 그대로 두는 글. 한글은 상태나 종류를 적은 낱말만 그대로 둔다. */
function isPlainAssigned(value: string, separator: string): boolean {
  return isAssignedReference(value)
    || PLAIN_WORD.test(withoutClosers(value))
    || ENV_LOOKUP.test(value)
    || PUNCTUATION_ONLY.test(value)
    || (/:\s+$/.test(separator) && HANGUL_STATE.test(value));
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
  return /^\S{4,}$/.test(withoutRareSpaces(value)) && !isReference(value) && !isAlreadyMasked(value)
    && (value.length >= 8 || hasMixedCharacters(value));
}

/** `token=>hash(token)` 처럼 받은 이름을 그대로 쓰는 함수인지 */
function isArrowBody(name: string, separator: string, value: string): boolean {
  return separator.startsWith('=>') && /^[a-z][A-Za-z]*\(/.test(value) && namesOnlyKnownText(value)
    && value.slice(value.indexOf('(') + 1).startsWith(name);
}

function isTokenCount(before: string, value: string): boolean {
  if (isCountPrefix(before)) {
    return /^\d{1,7}(?:\.\d{1,4})?[)\]};]?$/.test(value) || /^[a-z][A-Za-z]{0,40}\.(?:length|size|count)$/.test(value)
      || (!before.endsWith('-') && /^[a-z]{1,10}[)\]};]?$/.test(value));
  }
  return /[A-Za-z]_?$/.test(before) && !/(?:access|auth)[_-]?$/i.test(before) && /^\d{1,3}[)\]};]?$/.test(value);
}

/** `startsWith("password:")` 처럼 이름만 든 글의 닫는 따옴표인지 */
export function closesNameLiteral(text: string, nameStart: number, valueStart: number): boolean {
  const quote = text.charAt(valueStart);
  const opened = text.slice(Math.max(0, nameStart - 40), nameStart).replace(/\w+$/, '');
  return /["']/.test(quote) && opened.endsWith(quote) && /^[)\]]{1,8}(?:[;,]|\s?\{)?(?:$|\s)/.test(text.slice(valueStart + 1, valueStart + 13));
}

/**
 * `split("token=")[1]` 처럼 이름만 든 글을 닫고 코드가 이어지면, 값을 줄 끝이 아니라 빈칸이나 쉼표까지로 줄인다.
 * @param value 따옴표에서 시작해 읽은 값
 */
export function withinClosedName(text: string, found: RegExpExecArray, value: string): string {
  const keyQuote = found[3];
  const quote = value.charAt(0);
  if (keyQuote !== undefined || !/["']/.test(quote) || (value.length > 1 && value.endsWith(quote))) return value;
  const line = text.slice(Math.max(0, found.index - CONTEXT_LOOKBACK), found.index);
  if (count(line.slice(line.lastIndexOf('\n') + 1), quote) % 2 === 0) return value;
  return /^["'](?=\s?[)\].+&|`[]|,\s)[^\s,;]*/.exec(value)?.[0] ?? value;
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

/** 묶음의 여는 자리인지. 묶음 안의 값은 이어서 따로 본다. 이름 없이 겹친 묶음과 닫은 뒤에 붙은 글은 값으로 본다. */
function isOpenedObject(value: string, separator: string, keyQuote: string | undefined): boolean {
  if (keyQuote === undefined && (NESTED_OBJECT.test(value) || GLUED_TO_OBJECT.test(value))) return false;
  return (OPENED_OBJECT.test(value) && (keyQuote !== undefined || !value.endsWith(':') || /\s$/.test(separator)))
    || (OBJECT_LITERAL.test(value) && (keyQuote !== undefined || NESTED_SECRET_NAME.test(value)));
}

/** 따옴표 없는 값이 이름, 비교, 코드, 개수처럼 비밀이 아닌 글인지 */
export function isPlainValue(text: string, found: RegExpExecArray, value: string, rule: RedactionRule): boolean {
  if (value.length >= MAX_JUDGED_VALUE) return false;
  const [head, name = '', , keyQuote, separator = ''] = found;
  const end = found.index + head.length + value.length;
  const after = text.slice(end, end + 80);
  if (isAlreadyMasked(value) || isPlainAssigned(value, separator) || isNestedName(separator, value, after)) return true;
  if (keyQuote !== undefined && isOpenedObject(value, separator, keyQuote)) return true;
  if (NAMED_ARGUMENT_CALL.test(value) || /(?:==|=>)\s+$/.test(separator)) return true;
  // `key:value` 는 짝의 모양을 말하는 글이다.
  if (name.toLowerCase() === 'key' && /^values?$/.test(withoutClosers(value))) return true;
  const line = text.slice(Math.max(0, found.index - CONTEXT_LOOKBACK), found.index);
  const before = line.slice(line.lastIndexOf('\n') + 1);
  if (rule === 'TOKEN' && isTokenCount(before.slice(-16), value)) return true;
  if (hasLiteralWord(value)) return false;
  if (isOpenedObject(value, separator, keyQuote)) return true;
  if (/:\s*$/.test(separator) && TYPE_ANNOTATION.test(value)) return true;
  if (!isInCode(before, separator, value, after)) return false;
  return isArrowBody(name, separator, value)
    || MEMBER_REFERENCE.test(withoutClosers(value))
    || isCall(value, separator, after);
}

/**
 * 따옴표로 싼 이름의 값이 `"authorization": "required"`, `"nextToken": "abc"` 처럼 비밀이 아닌 낱말인지
 * @param before 이름 가운데 `token` 앞의 글
 */
export function isPlainField(before: string, value: string, rule: RedactionRule): boolean {
  return PLAIN_WORD.test(value) || (rule === 'TOKEN' && /^[a-z]{1,10}$/.test(value) && isCountPrefix(before));
}

/** 선택 항목 바로 뒤의 글이 비밀 값인지 */
export function isCliSecret(flag: string, value: string): boolean {
  if (/^\d{1,7}$/.test(value) && isCountPrefix(flag.replace(/token\s+$/i, ''))) return false;
  return /passw(?:or)?d\s/i.test(flag) ? !FLAG_PROSE.test(value) && !isPlainLiteral(value) : /\d/.test(value);
}

/** 값 끝의 문장 부호. 부호뿐인 값에서는 빈 글이다. */
export function trailingMarks(value: string): string {
  const marks = /[.,;)*]+$/.exec(value)?.[0] ?? '';
  return marks.length < value.length ? marks : '';
}

/** 「비밀번호는 값」 의 값이 비밀인지. isStated 는 값이라고 못 박은 문장인지, isAside 는 뒤에 다른 말이 이어지는지다. */
export function isSpokenSecret(value: string, isPassword: boolean, isStated: boolean, isAside: boolean): boolean {
  const secret = value.slice(0, value.length - trailingMarks(value).length);
  if (isAside && (secret.length < 8 || !hasMixedCharacters(secret) || PASSWORD_PROPERTY.test(secret))) return false;
  const isPath = ROOTED_PATH.test(secret) || (RELATIVE_PATH.test(secret) && !(isStated && /\d/.test(secret)));
  if (isReference(secret) || isNamedHolder(secret) || PLAIN_WORD.test(secret) || PLAIN_URL.test(secret) || FILE_OR_NAME.test(secret) || isPath) return false;
  return isPassword ? isStated || hasMixedCharacters(secret) : secret.length >= 8 && hasMixedCharacters(secret);
}

export function isEnglishPassword(value: string, isAside: boolean): boolean {
  if (!hasMixedCharacters(value) || PLAIN_WORD.test(value)) return false;
  return !isAside || (value.length >= 8 && /\d/.test(value) && !PASSWORD_PROPERTY.test(value));
}
