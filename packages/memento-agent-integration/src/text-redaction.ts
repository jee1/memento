/**
 * 글에서 비밀 값과 개인정보를 `[REDACTED:<RULE>]` 로 바꾸는 규칙.
 *
 * 훅 수집, 서버 수집, 세션 요약이 이 파일 하나를 쓴다. 형태를 더할 때는 여기에만 더한다.
 * 규칙은 입력 길이에 비례해 끝나야 한다. 반복은 상한을 두고, 겹치는 반복을 만들지 않는다.
 */
import type { RedactionRule } from './types.js';

export type RedactionCounts = Map<RedactionRule, number>;

const KEY_RULES: Array<[RegExp, RedactionRule]> = [
  [/(?:^|_)api_?key(?:$|_)/i, 'API_KEY'],
  [/(?:^|_)token(?:$|_)/i, 'TOKEN'],
  [/(?:^|_)password(?:$|_)/i, 'PASSWORD'],
  [/(?:^|_)credential(?:s)?(?:$|_)/i, 'CREDENTIAL'],
];
/** camelCase 와 `-` 를 `_` 로 맞춘 뒤 보는 이름. 글과 숫자 값만 가린다. */
const NORMALIZED_KEY_RULES: Array<[RegExp, RedactionRule]> = [
  [/(?:^|_)api_?key$/, 'API_KEY'],
  [/(?:^|_)(?:token|authorization)$/, 'TOKEN'],
  [/(?:^|_)(?:password|passwd|passphrase|pwd)$|password$/, 'PASSWORD'],
  [/(?:^|_)secret(?:_(?:access_)?key)?$|(?:^|_)(?:access|private|encryption|signing|master)_key$/, 'CREDENTIAL'],
];
const NON_SECRET_CONTROL_KEYS = new Set(['token_budget']);
const IDENTIFIER_KEY = /(?:^|_)(?:id|sha256|hash)$/i;

const PRIVATE_KEY_BLOCK =
  /-----BEGIN (?:[A-Z0-9 ]{1,40} )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]{1,40} )?PRIVATE KEY-----|$)/gi;

/** `scheme://user:password@host` 의 password 자리 */
const URL_PASSWORD =
  /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{1,30}:\/\/[^\s:@/?#"'<>]{0,200}:)([^\s/?#"'<>]{1,300}|(?!\d{1,5}[/?#])[^\s"'<>]{1,300}?)(?=@)/gi;

const QUOTED_VALUE = [
  String.raw`"[^"\\]*(?:\\[\s\S][^"\\]*)*"`,
  String.raw`'[^'\\]*(?:\\[\s\S][^'\\]*)*'`,
  String.raw`\\{1,4}"[^"]*"`,
  String.raw`\\{1,4}'[^']*'`,
  String.raw`["'][^\n]*`,
].join('|');
const ASSIGNED_NAME = [
  String.raw`api(?:[_-]|\s)?key`,
  'token',
  String.raw`\bbearer`,
  'authorization',
  'password',
  'passwd',
  'passphrase',
  '(?<![A-Za-z])pwd',
  String.raw`\bpw`,
  String.raw`\bcredentials?`,
  String.raw`secret\w{0,40}`,
  '(?:access|private|encryption|signing|master)[_-]?key',
  String.raw`\bkey`,
].join('|');
/** `이름 = 값`, `이름: 값`, `"이름": "값"`. 이름 앞의 접두어(DB_, github)는 그대로 둔다. */
// eslint-disable-next-line security/detect-non-literal-regexp -- 위 고정 상수 조각만 잇는다
const ASSIGNMENT = new RegExp(
  String.raw`(${ASSIGNED_NAME})(\d{0,3})(\\{0,4}["'])?(\s{0,64}(?::=|=>|={1,3}|:)\s{0,64})((?:Bearer|Basic|Digest|Token)\s+)?(${QUOTED_VALUE}|[^\s,;]+)`,
  'gi',
);
/** 환경 변수로 쓰는 `REDIS_PASS=값`. 소문자 `tests_pass=` 는 대상이 아니다. */
const ENV_PASS = /(?<=[A-Z0-9]_)(PASS=)("[^"\n]*"|'[^'\n]*'|[^\s,;]+)/g;
/** `pass: "값"`. 시험 결과의 `pass` 와 가르려고 값의 모양을 함께 본다. */
const PASS_FIELD = /(\bpass\\{0,4}["']?\s{0,8}[:=]\s{0,8}\\{0,4}["'])([^"'\n\\]{4,200})(?=\\{0,4}["'])/gi;
const CLI_SECRET_FLAG =
  /(--(?:[a-z0-9]{1,20}-){0,3}(?:password|passwd|token|secret|api-?key)\s{1,8})("[^"\n]*"|'[^'\n]*'|[!-~]+)/gi;
/** curl 의 `-u user:password`. 다른 명령의 `-u uid:gid` 와 가르려고 앞에 curl 이 있는지 따로 본다. */
const CURL_USER_QUOTED =
  /((?<=\s)(?:-[A-Za-z]{0,8}u|--user|--proxy-user)(?:\s{1,8}|=)?)(\\{0,4}["'])([^:"'\n[]{1,200}:)((?:(?!\2)[^\n]){1,300})(?=\2)/g;
const CURL_USER =
  /((?<=\s)(?:-[A-Za-z]{0,8}u|--user|--proxy-user)(?:\s{1,8}|=)?)(\\{0,4}["']|)([^\s:"'[]{1,200}:)([^\s"']{1,300})/g;
const CURL_LOOKBACK = 2_000;
const BEARER_VALUE = /(\bBearer\s{1,8})([A-Za-z0-9._~+/-]{16,}=*)/gi;

// eslint-disable-next-line security/detect-non-literal-regexp -- 고정 상수 조각만 잇는다
const KOREAN_SECRET = new RegExp(
  String.raw`(비밀번호|비번|패스워드|암호|토큰|시크릿|(?:API|인증|접속|비밀|액세스|보안)\s?키)`
  + String.raw`(\s?(?:는|은|가|이|를|을)\s{0,3}|\s{0,3}[:=]\s{0,3}|\s{1,3})`
  + '(["\'`「『*(]{0,3})'
  + '([!#-&(-_a-~]{4,128})'
  + '(?=["\'`」』*).,!?]{0,3}(?:\\s{0,3}'
  + '(?:(입니다|이에요|예요|이야(?!기)|이다|임(?![가-힣])|이고|이며|이었|였|인데|이니까)'
  + '|((?:으로|로)(?![가-힣])|라고|이라)'
  + '|(?=\\n|$))|[,.;]\\s))',
  'gi',
);
const KOREAN_PASSWORD_LABEL = /^(?:비밀번호|비번|패스워드|암호)$/;
const ENGLISH_PASSWORD =
  /(\bpass(?:word|code|phrase)\s{1,3}is\s{1,3})(["'`]?)([!#-&(-_a-~]{6,128})(?=["'`]?(?:[.,;!)]{0,2}(?:\s*$|\s*\n)|[.,;!]\s))/gim;

const RESIDENT_NUMBER =
  /(?<![\w-]|\d\.)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\s?-\s?[1-8]\d{6}(?![\w-])/g;
const LABELED_RESIDENT_NUMBER = /(주민(?:등록)?\s?번호[^\d\n]{0,12})\d{6}[\s-]{0,3}\d{7}(?!\d)/g;

const COMMIT_CONTEXT = /(?:\b(?:commit|HEAD|tree|parent|merge)\s{1,3}|\/(?:commit|commits|blob|tree)\/|커밋\s{1,3})$/i;
const HEX_VALUE = /\b(?:[0-9a-f]{32,}|[0-9A-F]{32,})\b/g;
const STANDALONE_RULES: Array<[RedactionRule, RegExp]> = [
  ['API_KEY', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ['TOKEN', /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g],
  ['TOKEN', /(?<![A-Za-z0-9])github_pat_\w{20,}/g],
  ['TOKEN', /(?<![A-Za-z0-9])glpat-[\w-]{20,}/g],
  ['TOKEN', /\bnpm_[A-Za-z0-9]{36}\b/g],
  ['TOKEN', /\bhf_[A-Za-z0-9]{30,}\b/g],
  ['TOKEN', /\bxox[abposr]-[A-Za-z0-9-]{10,}/g],
  ['API_KEY', /\bAIza[0-9A-Za-z_-]{35}\b/g],
];
const KEY_AND_JWT_RULES: Array<[RedactionRule, RegExp]> = [
  ['API_KEY', /\b(?:sk|pk)(?:[_-](?:live|test|proj))?[_-][A-Za-z0-9_-]{16,}\b/g],
  // `-` 뒤에서는 같은 글자들을 거듭 훑게 되므로 첫 마디 길이를 막는다.
  ['TOKEN', /(?:(?<![\w-])eyJ[\w-]{8,}|(?<=-)eyJ[\w-]{8,512})\.[\w-]{8,}\.[\w-]{8,}\b/g],
];
const TRAILING_RULES: Array<[RedactionRule, RegExp]> = [
  ['EMAIL', /\b[A-Z0-9._%+-]{1,64}@[A-Z0-9.-]{1,253}\.[A-Z]{2,24}\b/gi],
  ['PHONE', /(?<![\w-]|\d\.)(?:(?:\+?82[\s.-]?)(?:\(0\))?0?1[016789]|01[016789])[\s.-]\d{3,4}[\s.-]\d{4}(?![\w-])/g],
  ['PHONE', /(?<![\w-]|\d\.)(?:010|\+82\s?10)\d{8}(?![\w-])/g],
  ['PHONE', /(?<!\w)(?:\+\d{1,3}[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]\d{3}[\s.-]\d{4}(?!\w)/g],
  ['HIGH_ENTROPY_SECRET', /\b(?=[A-Za-z0-9]{32,}\b)(?=[A-Za-z0-9]*[A-Z])(?=[A-Za-z0-9]*[a-z])(?=[A-Za-z0-9]*\d)[A-Za-z0-9]+\b/g],
];

/** 값 자리에 오지만 비밀이 아닌 낱말: 타입, 리터럴, 예약어, 알고리즘 이름 */
const PLAIN_WORD =
  /^(?:string|number|boolean|bool|str|int|any|unknown|object|null|undefined|none|nil|true|false|void|never|await|new|async|function|required|optional|bcrypt|scrypt|jwt|totp|(?:oauth|hs|rs|es|sha|aes|md|base|utf|argon|pbkdf|rsa|ed|hmac)[-_]?\d{0,5}(?:\.\d)?)$/i;
const VARIABLE_REFERENCE = /^\$(?:[A-Z_][A-Z0-9_]*|\{[A-Za-z_][\w.]*(?::?-)?\}|\{\{[^{}]*\}\}|\([^()]*\))$|^\{\{[^{}]*\}\}$|^<[^<>\n]{1,60}>$|^\*{3,}$/;
const ENV_LOOKUP = /^(?:process\.env|import\.meta\.env|os\.environ|os\.getenv|env)[.[(]/;
/** 이름에 대소문자 마디나 점이 있는 호출, 또는 인자 없는 호출의 머리. 숫자는 `sha256`, `base64` 같은 이름에만 온다. */
const CALL_HEAD = /^(?:[a-z_$][\w$]*(?:[A-Z]|\.)[\w$.]*\(|[A-Za-z_$][\w$.]*\(\))/;
const CALL_NAME = /^(?:[A-Za-z_$.]|(?<=base|sha|md|utf|b|v)\d{1,3})+\(/i;
const GENERIC_HEAD = /^[A-Z][A-Za-z]*</;
/** 코드 조각만으로 된 글: 이름, 수, 따옴표 글, 괄호와 연산 기호 */
const CODE_TOKENS = /^(?:[A-Za-z_$][\w$]*(?![\w$])|\d+(?![\w$])|"[^"]*(?:"|$)|'[^']*(?:'|$)|`[^`]*(?:`|$)|[()[\]{}.:?!|&=+<>*/\\-])*$/;
const MEMBER_REFERENCE = /^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*){0,6}\??\.[\w$]*(?:password|passwd|token|secret|key|authorization)$/i;
const PUNCTUATION_ONLY = /^(?:[-*#|>.=]{1,3}|\$?[[{(]{1,3}[\]})]*)$/;
const OBJECT_LITERAL = /^\{["']?[\w$]{1,60}["']?:/;
const HANGUL_ONLY = /^[가-힣ㄱ-ㅎㅏ-ㅣ.,!?()~]+$/;
/** `/etc/app`, `~/keys`, `C:\work` */
const ROOTED_PATH = /^(?:~|\.{1,2}|[A-Za-z]:)?[/\\][\w.\\/-]*$/;
const RELATIVE_PATH = /^[\w.-]+(?:[/\\][\w.-]+)+$/;
/** 개수나 자리를 뜻하는 `max_token`, `nextToken` */
const COUNTED_TOKEN = /(?:max|min|next|prev|last|num|total|used|per|input|output|prompt|completion|context|cached|pad|eos|bos|unk|sep|stop|start|end)[_-]?$/i;
const FILE_OR_NAME = /\.[a-z]{1,5}$|^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$|^#|^[A-Z]+-\d+$/;

function increment(counts: RedactionCounts, rule: RedactionRule): void {
  counts.set(rule, (counts.get(rule) ?? 0) + 1);
}

function isReference(value: string): boolean {
  return value === '' || VARIABLE_REFERENCE.test(value);
}

function count(value: string, character: string): number {
  return value.split(character).length - 1;
}

/**
 * 호출이나 제네릭 타입인지. 값은 공백이나 쉼표에서 잘려 오므로 괄호가 안 닫혔으면 잘린 자리를 함께 본다.
 * @param next 값 바로 뒤 글자. 글의 끝이면 빈 글
 */
function isCallOrType(value: string, separator: string, next: string): boolean {
  const compact = separator === '=';
  const isCall = CALL_HEAD.test(value) && CALL_NAME.test(value);
  if (!isCall && (compact || !GENERIC_HEAD.test(value))) return false;
  if (!CODE_TOKENS.test(value)) return false;
  const closed = isCall ? count(value, '(') <= count(value, ')') : count(value, '<') <= count(value, '>');
  if (closed) return /[)>][^\w$]*$/.test(value);
  if (next === ',') return true;
  return !compact && (next === ' ' || /[([{]$/.test(value));
}

function isCodeOrProse(value: string): boolean {
  const bare = value.replace(/[)\]}?|>.:`'"]{1,8}$/, '');
  return isReference(value)
    || PLAIN_WORD.test(bare)
    || ENV_LOOKUP.test(value)
    || MEMBER_REFERENCE.test(bare)
    || PUNCTUATION_ONLY.test(value)
    || OBJECT_LITERAL.test(value)
    || HANGUL_ONLY.test(value);
}

function hasMixedCharacters(value: string): boolean {
  return /[A-Za-z]/.test(value) && (/\d/.test(value) || /[!@#$%^&*+=?~](?=.)/.test(value));
}

function looksLikePassword(value: string): boolean {
  return /^\S{4,}$/.test(value) && !isReference(value) && !value.startsWith('[REDACTED:')
    && (value.length >= 8 || hasMixedCharacters(value));
}

function assignedRule(name: string): RedactionRule {
  if (/^api/i.test(name)) return 'API_KEY';
  if (/^(?:token|bearer|authorization)/i.test(name)) return 'TOKEN';
  if (/^(?:pass|pwd|pw)/i.test(name)) return 'PASSWORD';
  return 'CREDENTIAL';
}

/** 따옴표로 싼 값이면 여는 쪽과 닫는 쪽을 떼어 돌려준다. 닫는 따옴표가 없으면 close 는 빈 글이다. */
function unquote(value: string): { open: string; inner: string; close: string } | null {
  const open = /^\\{0,4}["']/.exec(value)?.[0];
  if (!open) return null;
  const close = value.length >= open.length * 2 && value.endsWith(open) ? open : '';
  return { open, inner: value.slice(open.length, value.length - close.length), close };
}

function redactAssignments(text: string, counts: RedactionCounts): string {
  return text.replace(ASSIGNMENT, (
    match: string,
    name: string,
    digits: string,
    keyQuote: string | undefined,
    separator: string,
    scheme: string | undefined,
    value: string,
    offset: number,
  ) => {
    const lowerName = name.toLowerCase();
    // `{"key": "Enter"}` 는 흔한 자료 모양이라 따옴표로 싼 key 는 보지 않는다.
    if (lowerName === 'key' && (keyQuote || digits)) return match;
    const rule = assignedRule(name);
    const head = `${name}${digits}${keyQuote ?? ''}${separator}${scheme ?? ''}`;
    const quoted = unquote(value);
    if (quoted) {
      const innerScheme = /^(?:Bearer|Basic|Digest|Token)\s+/i.exec(quoted.inner)?.[0] ?? '';
      if (isReference(quoted.inner.slice(innerScheme.length))) return match;
      increment(counts, rule);
      return `${head}${quoted.open}${innerScheme}[REDACTED:${rule}]${quoted.close}`;
    }
    if (/==|=>/.test(separator) || isCodeOrProse(value)) return match;
    if (isCallOrType(value, separator, text.charAt(offset + match.length))) return match;
    if (lowerName === 'pwd' && /^~?\/[\w./-]*$/.test(value)) return match;
    const isCount = rule === 'TOKEN' && COUNTED_TOKEN.test(text.slice(Math.max(0, offset - 12), offset));
    if (isCount && /^\d{1,7}(?:\.\d{1,4})?[)\]};]?$/.test(value)) return match;
    if (rule === 'TOKEN' && /^\d{1,3}[)\]};]?$/.test(value)) return match;
    // 이미 가린 자리의 닫는 괄호는 꼬리로 세지 않는다. 두 번 가려도 결과가 같다.
    const body = value.slice(/^\[REDACTED:[A-Z_]+\]/.exec(value)?.[0].length ?? 1);
    const tail = (keyQuote ? /[}\]"']+$/ : /["']$/).exec(body)?.[0] ?? '';
    increment(counts, rule);
    return `${head}[REDACTED:${rule}]${tail}`;
  });
}

function isCurlCommand(text: string, offset: number): boolean {
  const before = text.slice(Math.max(0, offset - CURL_LOOKBACK), offset);
  let lineStart = before.lastIndexOf('\n');
  while (lineStart > 0 && before[lineStart - 1] === '\\') {
    lineStart = before.lastIndexOf('\n', lineStart - 1);
  }
  return /\bcurl\b/.test(before.slice(lineStart + 1));
}

function redactCredentialsInCommands(text: string, counts: RedactionCounts): string {
  const mask = (rule: RedactionRule): string => {
    increment(counts, rule);
    return `[REDACTED:${rule}]`;
  };
  const maskCurlUser = (
    match: string, flag: string, quote: string, user: string, password: string, offset: number, whole: string,
  ): string =>
    isReference(password) || password.startsWith('[REDACTED:') || /^\d+:\d+$/.test(`${user}${password}`)
      || !isCurlCommand(whole, offset)
      ? match
      : `${flag}${quote}${user}${mask('PASSWORD')}`;
  return text
    .replace(URL_PASSWORD, (match: string, prefix: string, password: string) =>
      isReference(password) ? match : `${prefix}${mask('PASSWORD')}`)
    .replace(CURL_USER_QUOTED, maskCurlUser)
    .replace(CURL_USER, maskCurlUser)
    .replace(CLI_SECRET_FLAG, (match: string, flag: string, value: string) => {
      const quoted = unquote(value);
      const inner = quoted?.inner ?? value;
      if (isReference(inner) || inner.startsWith('-') || (!quoted && !/\d/.test(inner))) return match;
      return `${flag}${quoted?.open ?? ''}${mask(assignedRule(flag.replace(/^.*?(?=password|passwd|token|secret|api)/i, '')))}${quoted?.close ?? ''}`;
    })
    .replace(ENV_PASS, (match: string, name: string, value: string) =>
      isCodeOrProse(unquote(value)?.inner ?? value) ? match : `${name}${mask('PASSWORD')}`)
    .replace(PASS_FIELD, (match: string, head: string, value: string) =>
      looksLikePassword(value) ? `${head}${mask('PASSWORD')}` : match);
}

function redactSentences(text: string, counts: RedactionCounts): string {
  return text
    .replace(KOREAN_SECRET, (
      match: string, label: string, separator: string, wrapper: string, value: string,
      copula: string | undefined, direction: string | undefined,
    ) => {
      const isPassword = KOREAN_PASSWORD_LABEL.test(label);
      const trailing = /[.,)*]+$/.exec(value)?.[0] ?? '';
      const secret = trailing.length < value.length ? value.slice(0, value.length - trailing.length) : value;
      const stated = /[:=]/.test(separator) || (copula !== undefined && direction === undefined);
      const isPath = ROOTED_PATH.test(secret) || (RELATIVE_PATH.test(secret) && !(stated && /\d/.test(secret)));
      if (isReference(secret) || PLAIN_WORD.test(secret) || FILE_OR_NAME.test(secret) || isPath) return match;
      if (isPassword ? !stated && !hasMixedCharacters(secret) : secret.length < 8 || !hasMixedCharacters(secret)) {
        return match;
      }
      const rule: RedactionRule = isPassword ? 'PASSWORD' : label === '토큰' ? 'TOKEN' : 'CREDENTIAL';
      increment(counts, rule);
      return `${label}${separator}${wrapper}[REDACTED:${rule}]${secret === value ? '' : trailing}`;
    })
    .replace(ENGLISH_PASSWORD, (match: string, prefix: string, quote: string, value: string) => {
      if (!hasMixedCharacters(value) || PLAIN_WORD.test(value)) return match;
      increment(counts, 'PASSWORD');
      return `${prefix}${quote}[REDACTED:PASSWORD]${/[.,;)]+$/.exec(value)?.[0] ?? ''}`;
    });
}

function redactMatches(text: string, rules: Array<[RedactionRule, RegExp]>, counts: RedactionCounts): string {
  return rules.reduce((current, [rule, pattern]) => current.replace(pattern, () => {
    increment(counts, rule);
    return `[REDACTED:${rule}]`;
  }), text);
}

export function redactString(value: string, counts: RedactionCounts): string {
  let text = redactMatches(value, [['PRIVATE_KEY_MATERIAL', PRIVATE_KEY_BLOCK]], counts);
  text = redactCredentialsInCommands(text, counts);
  text = redactAssignments(text, counts);
  text = redactSentences(text, counts);
  text = text.replace(BEARER_VALUE, (match: string, prefix: string, token: string) => {
    if (!/\d/.test(token)) return match;
    increment(counts, 'TOKEN');
    return `${prefix}[REDACTED:TOKEN]`;
  });
  text = text.replace(LABELED_RESIDENT_NUMBER, (_match: string, label: string) => {
    increment(counts, 'CREDENTIAL');
    return `${label}[REDACTED:CREDENTIAL]`;
  });
  text = redactMatches(text, [['CREDENTIAL', RESIDENT_NUMBER], ...STANDALONE_RULES], counts);
  const beforeHex = text;
  text = beforeHex.replace(HEX_VALUE, (match: string, offset: number) => {
    if (match.length === 40 && COMMIT_CONTEXT.test(beforeHex.slice(Math.max(0, offset - 16), offset))) return match;
    increment(counts, 'HIGH_ENTROPY_SECRET');
    return '[REDACTED:HIGH_ENTROPY_SECRET]';
  });
  return redactMatches(text, [...KEY_AND_JWT_RULES, ...TRAILING_RULES], counts);
}

/** 이름과 식별자에 쓰는 규칙. 모양만으로 토큰인 줄 아는 값만 바꾼다. */
export function redactIdentifier(value: string, counts: RedactionCounts = new Map()): string {
  return redactMatches(value, [...STANDALONE_RULES, ...KEY_AND_JWT_RULES], counts);
}

function redactEntries(value: object, counts: RedactionCounts): unknown {
  const names = new Set<string>();
  return Object.fromEntries(Object.entries(value).map(([key, item], index) => {
    const masked = redactIdentifier(key, counts);
    const name = names.has(masked) ? `${masked}#${index}` : masked;
    names.add(name);
    return [name, redactValue(item, counts, key)];
  }));
}

function keyRuleFor(key: string, value: unknown): RedactionRule | undefined {
  if (NON_SECRET_CONTROL_KEYS.has(key) || value === undefined) return undefined;
  const exact = KEY_RULES.find(([pattern]) => pattern.test(key))?.[1];
  if (exact) return exact;
  if ((typeof value !== 'string' && typeof value !== 'number') || value === '') return undefined;
  const normalized = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/-/g, '_').toLowerCase();
  if (/(?:^|_)pass$/.test(normalized)) {
    return typeof value === 'string' && looksLikePassword(value) ? 'PASSWORD' : undefined;
  }
  const rule = NORMALIZED_KEY_RULES.find(([pattern]) => pattern.test(normalized))?.[1];
  if (rule === 'TOKEN' && typeof value === 'number' && COUNTED_TOKEN.test(normalized.replace(/token$/, ''))) return undefined;
  if (/(?:^|_)pwd$/.test(normalized) && typeof value === 'string' && /^(?:~?\/|[A-Za-z]:\\)/.test(value)) return undefined;
  return rule;
}

export function redactValue(value: unknown, counts: RedactionCounts, key?: string): unknown {
  const keyRule = key ? keyRuleFor(key, value) : undefined;
  if (keyRule) {
    increment(counts, keyRule);
    return `[REDACTED:${keyRule}]`;
  }
  if (typeof value === 'string') {
    return key && IDENTIFIER_KEY.test(key) ? redactIdentifier(value, counts) : redactString(value, counts);
  }
  if (Array.isArray(value)) return value.map((item) => redactValue(item, counts));
  if (typeof value === 'object' && value !== null) return redactEntries(value, counts);
  return value;
}

/** 글 하나를 가린다. 가릴 값이 없으면 입력과 같은 글을 돌려준다. */
export function redactText(text: string): string {
  return redactString(text, new Map());
}

/** JSON 으로 읽은 값을 이름과 글 규칙으로 함께 가린다. 모양과 순서는 그대로다. */
export function redactStructured(value: unknown): unknown {
  return redactValue(value, new Map());
}
