/**
 * 글에서 비밀 값과 개인정보를 `[REDACTED:<RULE>]` 로 바꾸는 규칙.
 *
 * 훅 수집, 서버 수집, 세션 요약, 밖으로 보내는 글이 이 파일 하나를 쓴다. 가리는 형태는 여기에, 그대로 두는 형태는
 * `text-redaction-exemptions.ts` 에 더한다.
 * 규칙은 입력 길이에 비례해 끝나야 한다. 반복은 상한을 두고, 겹치는 반복을 만들지 않는다.
 */
import { applyRanges, assignedRanges, closingTail, endAfterName, gluedText, hasQuotedName, matchAt, unquote, type AssignedValue, type MaskedRange } from './assigned-ranges.js';
import { CUT, GLUED_NAME, gluedAfter, KOREAN_NAME, separatorsAtEnd, splitBeforeNames } from './next-names.js';
import { JOINER, joinNumbers, LONG_DASH, PART_OF_NUMBER, PHONE_NUMBERS, RESIDENT_NUMBER, splitNumbers, type ReplaceNumbers } from './number-patterns.js';
import {
  closesNameLiteral, CLOSING_BACKTICK, hasMixedCharacters, hasNamedSecret, INDENTED, isAlreadyMasked, isAsciiWord, isAssignedReference,
  isCheckResult, isCliSecret, isCountPrefix, isEnglishPassword, isMarkOnly, isPlainField, isPlainLiteral, isPlainValue, isReference,
  isSecretNameLabel, isSpokenSecret, looksLikePassword, MAX_JUDGED_VALUE, NESTED_NAME, PLAIN_WORD, trailingMarks, withinClosedName,
} from './text-redaction-exemptions.js';
import type { RedactionRule } from './types.js';

export type RedactionCounts = Map<RedactionRule, number>;
/** 가린 값 자리에 넣을 표식을 만든다. value 는 표식으로 바뀌는 글 그대로다. */
export type Mark = (found: { rule: RedactionRule; value: string }) => string;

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

/** 낱말의 첫머리. 글자로 적힌 `\\n` 바로 뒤도 첫머리로 본다. */
const START = String.raw`(?:\b|(?<=\\[nrt]))`;

function pattern(source: string, flags = 'g'): RegExp {
  // eslint-disable-next-line security/detect-non-literal-regexp -- 이 파일의 고정 상수 조각만 잇는다
  return new RegExp(source, flags);
}

const PRIVATE_KEY_BLOCK =
  /-----BEGIN (?:[A-Z0-9 ]{1,40} )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]{1,40} )?PRIVATE KEY-----|$)/gi;

/** `scheme://user:password@host` 의 password 자리. `localhost:${PORT}/@app`, `[::1]:80/@app` 의 `:` 뒤는 port 다. `:` 가 없어도 표식과 `@` 사이의 글은 가린다. */
const URL_PASSWORD =
  /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{1,30}:\/\/(?!\[[0-9a-f:]{2,45}\](?::\d{1,5})?[/?#])(?:\[REDACTED:[A-Z_]{1,40}\]|(?!\[REDACTED:)[^\s:@/?#"'<>]){0,200}(?::|(?<=\[REDACTED:[A-Z_]{1,40}\][,;]?)(?=[^\s:@/?#"'<>]{1,300}@)))(?!\d{2,5},[\w.+-]{1,64}@[\w-]{1,63}\.|\$?\{\w{0,40}port\}[/?#])([^\s/?#"'<>]{1,300}|(?!\d{1,5}[/?#])[^\s"'<>]{1,300}?)(?=@)/gi;

const QUOTED_VALUE = [
  String.raw`"""[\s\S]*?"""`,
  String.raw`'''[\s\S]*?'''`,
  // CSV 와 SQL 처럼 따옴표를 겹쳐 적은 글
  String.raw`""[^\s"',;:)\]}][^"\n]*""`,
  String.raw`''[^\s"',;:)\]}][^'\n]*''`,
  String.raw`(?:\\{1,4}"){2,3}[^\s"'\\,;:)\]}][^"\n]*"(?:\\{1,4}"){0,2}`,
  String.raw`"[^"\\]*(?:\\[\s\S][^"\\]*)*"`,
  String.raw`'[^'\\]*(?:\\[\s\S][^'\\]*)*'`,
  String.raw`\\{1,4}"[^"]*"`,
  String.raw`\\{1,4}'[^']*'`,
  String.raw`["'][^\n]*`,
].join('|');
const ASSIGNED_NAME = [
  String.raw`api(?:[_-]|\s)?key`,
  'token',
  String.raw`${START}bearer`,
  'authorization',
  'password',
  'passwd',
  'passphrase',
  String.raw`(?:(?<![A-Za-z])|(?<=\\[nrt]))pwd`,
  String.raw`${START}pw`,
  String.raw`${START}credentials?`,
  String.raw`secret\w{0,40}`,
  '(?:access|private|encryption|signing|master)[_-]?key',
  String.raw`${START}key`,
].join('|');
const AUTH_SCHEME = 'Bearer|Basic|Digest|Token|Api-?Key|Negotiate|NTLM|SSWS';
const LEADING_SCHEME = pattern(String.raw`^(?:${AUTH_SCHEME})\s+`, 'i');
const IS_SCHEME = pattern(`^(?:${AUTH_SCHEME})$`, 'i');
/** `이름 =`, `이름:`, `"이름":`. 이름 앞의 접두어(DB_, github)는 그대로 둔다. */
const ASSIGNMENT = pattern(
  String.raw`(${ASSIGNED_NAME})(\d{0,3})(\\{0,4}["'])?(\s*(?::=|=>|={1,3}|:)\s*)((?:${AUTH_SCHEME})(?!\s*[:=])\s+)?`,
  'gi',
);
const ASSIGNED_QUOTED_VALUE = pattern(QUOTED_VALUE, 'y');
const ASSIGNED_BARE_VALUE = pattern(String.raw`[^\s,;]{1,${MAX_JUDGED_VALUE}}`, 'y');
const REST_OF_BARE_VALUE = /[^\s,;]*/y;
const NESTED_QUOTED_NAME_LIMIT = 100;
const [MAX_TAIL, NAME_LOOKBACK] = [200, 80];
/** YAML 의 `password: |` 아래 들여 쓴 글 */
const YAML_BLOCK = pattern(
  String.raw`((?:api[_-]?key|token|password|passwd|passphrase|secret|[_-]key)["']?:[ \t]{0,8}[|>][+-]?[ \t]{0,8}\r?\n)([ \t]{1,40})([^\s][^\n]*(?:\n\2[^\n]*)*)`,
  'gi',
);
/** `APP_SECRETS={"stripe":"값"}` 처럼 비밀 묶음의 이름 아래 있는 짝들 */
const SECRET_MAP = pattern(
  String.raw`(${START}(?:\w{0,40}_)?(?:secrets|credentials)\\{0,4}["']?\s{0,8}[:=]\s{0,8}\{)([^{}]{1,2000})(?=\})`,
  'gi',
);
const MAP_VALUE = /(:\s{0,8}\\{0,4}["'])([^"'\\\n]{4,300})(?=\\{0,4}["'])/g;
/** `process.env.DB_PASSWORD || "값"` 의 기본값 */
const ENV_FALLBACK =
  /(\b(?:process\.env|import\.meta\.env)(?:\.|\[["']?)(\w{1,60})(?:["']?\])?\s{0,3}(?:\|\||\?\?)\s{0,3}(["'`]))([^"'`\n]{4,300})(?=\3)/g;
const SECRET_ENV_NAME = /pass|pw|token|secret|key|credential/i;
/** 환경 변수로 쓰는 `REDIS_PASS=값`. 소문자 `tests_pass=` 는 대상이 아니다. */
const ENV_PASS = /(?<=[A-Z0-9]_)(PASS["']?\s{0,3}[:=]\s{0,3})("[^"\n]*"|'[^'\n]*'|[^\s,;]+)/g;
/** `pass: "값"`. 시험 결과의 `pass` 와 가르려고 값의 모양을 함께 본다. */
const PASS_FIELD = pattern(
  String.raw`(${START}pass\\{0,4}["']?\s{0,8}[:=]\s{0,8}\\{0,4}["'])([^"'\n\\]{4,200})(?=\\{0,4}["'])`,
  'gi',
);
const CLI_SECRET_FLAG =
  /(--(?:[a-z0-9]{1,20}-){0,3}(?:password|passwd|token|secret(?:-(?:access-)?key)?|access-key|api-?key)\s{1,8})(?![:=])("[^"\n]*"|'[^'\n]*'|[!-~\uFDD0-\uFDEF]+)/gi;
/** curl 의 `-u user:password`. 다른 명령의 `-u uid:gid` 와 가르려고 앞에 curl 이 있는지 따로 본다. */
const CURL_USER_QUOTED =
  /((?<=\s)(?:-[A-Za-z]{0,8}u|--user|--proxy-user)(?:\s{1,8}|=)?)(\\{0,4}["'])([^:"'\n[]{1,200}:)((?:(?!\2)[^\n]){1,300})(?=\2)/g;
const CURL_USER =
  /((?<=\s)(?:-[A-Za-z]{0,8}u|--user|--proxy-user)(?:\s{1,8}|=)?)(\\{0,4}["']|)([^\s:"'[]{1,200}:)([^\s"']{1,300})/g;
/** `-u user:'password'` 처럼 password 만 따옴표로 싼 모양 */
const CURL_USER_INNER_QUOTED =
  /((?<=\s)(?:-[A-Za-z]{0,8}u|--user|--proxy-user)(?:\s{1,8}|=)?)()([^\s:"'[]{1,200}:(\\{0,4}["']))((?:(?!\4)[^\n]){1,300})(?=\4)/g;
const CURL_LOOKBACK = 2_000;
const BEARER_CHARS = String.raw`[A-Za-z0-9._~+/${JOINER}-]`;
const BEARER_VALUE = pattern(String.raw`(${START}Bearer\s{1,8})(${BEARER_CHARS}{16,}=*|${BEARER_CHARS}{1,15}=*${CUT})`, 'gi');
const BEARER_TOKEN = pattern(`^${BEARER_CHARS}{16,}`, '');

const KOREAN_SECRET = pattern(
  String.raw`(${KOREAN_NAME})`
  + String.raw`(\s?(?:는|은|가|이|를|을)\s{0,3}|\s{0,3}[:=]\s{0,3}|\s{1,3})`
  + '(["\'`「『*(]{0,3})'
  + String.raw`([!#-&(-_a-~${JOINER}${LONG_DASH}]{4,128}|[!#-&(-_a-~]{1,3}${CUT})`
  + '(?=["\'`」』*).,!?]{0,3}(?:\\s{0,3}'
  + '(?:(입니다|이에요|예요|이야(?!기)|이다|임(?![가-힣])|이고|이며|이었|였|인데|이니까|에요|(?:야|고)(?![가-힣]))'
  + '|((?:으로|로)(?![가-힣])|라고|이라)'
  + '|(?<=[!-~])((?:를|을|이|가|은|는|도|만|와|과|랑|이랑|하고|(?:으)?로(?:만|도|는)|니까|요|거든|거든요|네|네요|다)(?![가-힣]))'
  + `|(?=\\n|$))|[,.;]\\s|(\\s)|(${GLUED_NAME})))`,
  'gi',
);
const KOREAN_PASSWORD_LABEL = /^(?:비밀번호|비번|패스워드|암호)$/;
const ENGLISH_PASSWORD = pattern(
  String.raw`(\bpass(?:word|code|phrase)\s{1,3}is(?:\s?:)?\s{1,3})(["'\x60]?)((?:(?!["'\x60])[!-~${JOINER}${LONG_DASH}]){6,128}|(?:(?!["'\x60])[!-~]){1,5}${CUT})`
  + String.raw`(?=["'\x60]{0,2}(?:[.,;!)]{0,2}(?:\s*$|\s*\n)|[.,;!]\s|(\s)|(${GLUED_NAME})))`,
  'gim',
);
const LABELED_RESIDENT_NUMBER = /(주민(?:등록)?\s?번호[^\d\n]{0,12})\d{6}[\s-]{0,3}\d{7}(?!\d)/g;

const COMMIT_CONTEXT = /(?:\b(?:commit|HEAD|tree|parent|merge)\s{1,3}|\/(?:commit|commits|blob|tree)\/|커밋\s{1,3})$/i;
const HEX_VALUE = pattern(String.raw`${START}(?:[0-9a-f]{32,}|[0-9A-F]{32,})\b`);
const STANDALONE_RULES: Array<[RedactionRule, RegExp]> = [
  ['API_KEY', pattern(String.raw`${START}(?:AKIA|ASIA)[A-Z0-9]{16}\b`)],
  ['TOKEN', pattern(String.raw`${START}gh[pousr]_[A-Za-z0-9]{36,}\b`)],
  ['TOKEN', /(?:(?<![A-Za-z0-9])|(?<=\\[nrt]))github_pat_\w{20,}/g],
  ['TOKEN', /(?:(?<![A-Za-z0-9])|(?<=\\[nrt]))glpat-[\w-]{20,}/g],
  ['TOKEN', pattern(String.raw`${START}npm_[A-Za-z0-9]{36}\b`)],
  ['TOKEN', pattern(String.raw`${START}hf_[A-Za-z0-9]{30,}\b`)],
  ['TOKEN', pattern(String.raw`${START}xox[abposr]-[A-Za-z0-9-]{10,}`)],
  ['API_KEY', pattern(String.raw`${START}AIza[0-9A-Za-z_-]{35}\b`)],
];
const KEY_BY_PREFIX = pattern(String.raw`${START}(?:sk|pk)(?:[_-](?:live|test|proj))?[_-][A-Za-z0-9_-]{16,}\b`);
/** 점으로 이은 세 마디. 첫 마디 안에서 `eyJ` 가 시작하는 자리는 따로 찾아 같은 글자를 거듭 훑지 않는다. */
const THREE_PARTS = /(?<![\w-])([\w-]{11,})\.[\w-]{8,}\.[\w-]{8,}\b/g;
const EMAIL_ADDRESS = String.raw`[A-Z0-9_][A-Z0-9._%+-]*@[A-Z0-9.-]+\.[A-Z]{2,}\b`;
const TRAILING_RULES: Array<[RedactionRule, RegExp]> = [
  ['EMAIL', pattern(String.raw`(?<![A-Z0-9._%+-])(?<lead>[.%+-]*)${EMAIL_ADDRESS}(?:[.%+-]+${EMAIL_ADDRESS})*`, 'gi')],
  ...PHONE_NUMBERS.map((number): [RedactionRule, RegExp] => ['PHONE', number]),
  ['HIGH_ENTROPY_SECRET', /\b(?=[A-Za-z0-9]{32,}\b)(?=[A-Za-z0-9]*[A-Z])(?=[A-Za-z0-9]*[a-z])(?=[A-Za-z0-9]*\d)[A-Za-z0-9]+\b/g],
];

export const plainMark: Mark = ({ rule }) => `[REDACTED:${rule}]`;

function countingMark(counts: RedactionCounts): Mark {
  return (found) => {
    counts.set(found.rule, (counts.get(found.rule) ?? 0) + 1);
    return plainMark(found);
  };
}

function assignedRule(name: string): RedactionRule {
  if (/^api/i.test(name)) return 'API_KEY';
  if (/^(?:token|bearer|authorization)/i.test(name)) return 'TOKEN';
  if (/^(?:pass|pwd|pw)/i.test(name)) return 'PASSWORD';
  return 'CREDENTIAL';
}

/** 따옴표 안의 글이 값이 아니라 참조인지. 작은따옴표 안의 `$이름` 은 풀리지 않는 글자다. */
function isQuotedReference(quoted: { open: string; inner: string }): boolean {
  const inner = quoted.inner.slice(LEADING_SCHEME.exec(quoted.inner)?.[0].length ?? 0);
  return isAssignedReference(inner) && !(quoted.open.includes("'") && /^\$[A-Z_(]/.test(inner));
}

/** 따옴표로 싼 값의 앞뒤에 남길 글. 비밀이 아니면 undefined 다. */
function maskQuotedValue(value: string, separator: string, after: string): { open: string; close: string } | undefined {
  const quoted = unquote(value);
  if (!quoted) return undefined;
  const innerScheme = LEADING_SCHEME.exec(quoted.inner)?.[0] ?? '';
  const isName = value.length <= NESTED_QUOTED_NAME_LIMIT && INDENTED.test(separator)
    && NESTED_NAME.test(`${quoted.inner}:`) && /^\s{0,8}:\s/.test(after);
  if (/==/.test(separator) && PLAIN_WORD.test(quoted.inner)) return undefined; // `typeof token === 'string'`
  if (isName || isQuotedReference(quoted)) return undefined;
  return { open: quoted.open + innerScheme, close: quoted.close };
}

/** namedEnd 는 이름을 적은 따옴표 글이 끝난 자리다. */
type Assigned = MaskedRange & { namedEnd?: number };

/** 이름 뒤에서 가릴 자리. 비밀이 아니면 undefined 이고, 부르는 쪽이 값 안쪽을 이어서 본다. */
function maskAssignedValue(text: string, found: RegExpExecArray): Assigned | undefined {
  const [head, name = '', digits = '', keyQuote, separator = ''] = found;
  // `{"key": "Enter"}`, `event.key === "Enter"` 는 흔한 모양이라 따옴표로 싼 key 와 비교하는 key 는 보지 않는다.
  if (/^key$/i.test(name) && (keyQuote || digits || /==\s/.test(separator))) return undefined;
  const rule = assignedRule(name);
  const start = found.index + head.length;
  const quotedValue = withinClosedName(text, found, matchAt(ASSIGNED_QUOTED_VALUE, text, start));
  // `startsWith("password:")`, `hasPassword: "false"`
  if ((quotedValue && !keyQuote && closesNameLiteral(text, found.index, start)) || /^(["'])(?:true|false)\1$/i.test(quotedValue)) return undefined;
  if (quotedValue) {
    const end = start + quotedValue.length;
    const isPlain = keyQuote !== undefined && gluedText(text, end, false) === '' && isPlainField(text.slice(Math.max(0, found.index - 16), found.index), unquote(quotedValue)?.inner ?? '', rule);
    const masked = isPlain ? undefined : maskQuotedValue(quotedValue, separator, text.slice(end, end + 9));
    const glued = gluedText(text, end, masked !== undefined);
    if (masked !== undefined) return { ...masked, start, end: end + glued.length, namedEnd: hasQuotedName(quotedValue) ? end : undefined, rule };
    return glued ? { open: quotedValue, close: '', start, end: end + glued.length, rule } : undefined;
  }
  const value = matchAt(ASSIGNED_BARE_VALUE, text, start);
  if (value === '' || isPlainValue(text, found, value, rule)) return undefined;
  const word = value + matchAt(REST_OF_BARE_VALUE, text, start + value.length);
  // `token:password="여러 낱말"` 은 닫는 따옴표까지 한 값이다.
  const opened = /[:=>](["'])[^"']*$/.exec(word.slice(-MAX_TAIL))?.[1];
  const whole = opened ? word + matchAt(opened === '"' ? /[^"\n]{1,300}"/y : /[^'\n]{1,300}'/y, text, start + word.length) : word;
  // 이미 가린 자리의 닫는 괄호는 꼬리로 세지 않는다. 두 번 가려도 결과가 같다.
  const marker = whole.lastIndexOf('[REDACTED:');
  const body = whole.slice(marker < 0 ? 1 : whole.indexOf(']', marker) + 1 || whole.length).slice(-MAX_TAIL);
  return { open: '', close: closingTail(body, Boolean(keyQuote)), start, end: start + whole.length, rule };
}

/** 옆 이름의 값과 겹쳐 보는 자리에서 값이 비밀이 아닌지 */
function isKeptValue(text: string, { index, name, separator, value, rule }: AssignedValue): boolean {
  if (isAlreadyMasked(value)) return true;
  const start = index + name.length + separator.length;
  const end = start + value.length;
  if (/^["']/.test(value)) {
    if (/^["']+$/.test(value) || closesNameLiteral(text, index, start)) return true;
    if (value.length > 1 && value.endsWith(value.charAt(0))) {
      return maskQuotedValue(value, separator, text.slice(end, end + 9)) === undefined;
    }
    return false;
  }
  if (IS_SCHEME.test(value) && /^\s+\S/.test(text.slice(end, end + 9))) return true;
  const operator = /^[=>]{0,2}/.exec(value)?.[0] ?? '';
  const operand = value.slice(operator.length);
  const found = Object.assign([name + separator + operator, name, '', undefined, separator + operator], { index, input: text });
  return operand === '' || isPlainValue(text, found as unknown as RegExpExecArray, operand, rule);
}

function redactAssignments(text: string, mark: Mark): string {
  const ranges: MaskedRange[] = [];
  let [done, covered] = [0, 0]; // covered 는 뒤에 붙어 함께 가리는 글의 끝. 다음 이름은 done 부터 찾는다.
  ASSIGNMENT.lastIndex = 0;
  for (let found = ASSIGNMENT.exec(text); found; found = ASSIGNMENT.exec(text)) {
    const start = found.index + found[0].length;
    // 앞 값 안에서 시작하는 이름은 그 값이 앞 값의 끝을 넘을 때만 새로 본다.
    const value = start < done ? undefined : maskAssignedValue(text, found);
    if (!value) {
      if (start < done) ASSIGNMENT.lastIndex = found.index + (found[1]?.length ?? 1);
      continue;
    }
    if (value.namedEnd !== undefined && value.namedEnd >= covered) covered = endAfterName(text, value.namedEnd, (part) => redactShapes(part, plainMark));
    ranges.push({ ...value, end: Math.max(value.end, value.namedEnd === undefined ? 0 : covered) });
    done = value.end;
    ASSIGNMENT.lastIndex = Math.max(start, done - NAME_LOOKBACK); // 끝에 걸친 이름을 다시 찾는다
  }
  return applyRanges(text, [...ranges, ...assignedRanges(text, (value) => isKeptValue(text, value))], mark);
}

function isCurlCommand(text: string, offset: number): boolean {
  const before = text.slice(Math.max(0, offset - CURL_LOOKBACK), offset);
  let lineStart = before.lastIndexOf('\n');
  while (lineStart > 0 && before[lineStart - 1] === '\\') {
    lineStart = before.lastIndexOf('\n', lineStart - 1);
  }
  return /\bcurl\b/.test(before.slice(lineStart + 1));
}

function redactSecretMaps(text: string, mark: Mark): string {
  return text.replace(SECRET_MAP, (_match: string, head: string, body: string) =>
    `${head}${body.replace(MAP_VALUE, (pair: string, before: string, value: string) =>
      looksLikePassword(value) && hasMixedCharacters(value) ? `${before}${mark({ rule: 'CREDENTIAL', value })}` : pair)}`);
}

function redactCredentialsInCommands(text: string, mark: Mark, space: string): string {
  const maskCurlUser = (
    match: string, flag: string, quote: string, user: string, password: string, offset: number, whole: string,
  ): string =>
    isReference(password) || isAlreadyMasked(password) || /^\d+:\d+$/.test(`${user}${password}`)
      || !isCurlCommand(whole, offset)
      ? match
      : `${flag}${quote}${user}${mark({ rule: 'PASSWORD', value: password })}`;
  return text
    .replace(URL_PASSWORD, (match: string, prefix: string, password: string) =>
      isReference(password) ? match : `${prefix}${mark({ rule: 'PASSWORD', value: password })}`)
    .replace(CURL_USER_QUOTED, maskCurlUser)
    .replace(CURL_USER, maskCurlUser)
    .replace(CURL_USER_INNER_QUOTED, (
      match: string, flag: string, quote: string, user: string, _inner: string, password: string, offset: number, whole: string,
    ) => maskCurlUser(match, flag, quote, user, password, offset, whole))
    .replace(CLI_SECRET_FLAG, (match: string, flag: string, value: string) => {
      const quoted = unquote(value);
      const inner = quoted?.inner ?? value;
      if (isReference(inner) || inner.startsWith('-') || /^--no-/i.test(flag) || (!quoted && (isSecretNameLabel(inner) || !isCliSecret(flag, inner.replace(CLOSING_BACKTICK, ''))))) return match;
      const tail = quoted ? quoted.close : /["'`][)}\].,:;]{0,3}$/.exec(value.slice(1))?.[0] ?? ''; // 글로 적은 명령의 닫는 따옴표
      const rule = assignedRule(flag.replace(/^.*?(?=password|passwd|token|secret|api)/i, ''));
      return `${flag}${quoted?.open ?? ''}${mark({ rule, value: quoted ? inner : inner.slice(0, inner.length - tail.length) })}${tail}`;
    })
    .replace(ENV_PASS, (match: string, name: string, value: string, offset: number, whole: string) => {
      const quoted = unquote(value);
      const inner = quoted?.inner ?? value;
      const isSecret = (word: string): boolean => !isPlainLiteral(word) && !isCheckResult(word.replace(CLOSING_BACKTICK, ''))
        && (name === 'PASS=' || (looksLikePassword(word) && hasMixedCharacters(word)));
      const glued = gluedAfter(whole, offset + match.length, space)?.split(/[,;]/)[0];
      if (!isSecret(inner) && !(glued && !isMarkOnly(value) && isSecret(value + glued))) return match;
      const tail = quoted ? '' : CLOSING_BACKTICK.exec(inner)?.[0] ?? '';
      return `${name}${quoted?.open ?? ''}${mark({ rule: 'PASSWORD', value: inner.slice(0, inner.length - tail.length) })}${quoted?.close ?? tail}`;
    })
    .replace(ENV_FALLBACK, (match: string, head: string, name: string, _quote: string, value: string) =>
      SECRET_ENV_NAME.test(name) && looksLikePassword(value) ? `${head}${mark({ rule: assignedRule(name), value })}` : match)
    .replace(YAML_BLOCK, (match: string, head: string, indent: string, body: string) =>
      /^\[REDACTED:[A-Z_]{1,40}\]\s*$/.test(body) ? match : `${head}${indent}${mark({ rule: 'CREDENTIAL', value: body })}`)
    .replace(PASS_FIELD, (match: string, head: string, value: string) =>
      looksLikePassword(value) && !isCheckResult(value) ? `${head}${mark({ rule: 'PASSWORD', value })}` : match);
}

function redactSentences(text: string, mark: Mark, space: string): string {
  return text
    .replace(KOREAN_SECRET, (
      match: string, label: string, separator: string, wrapper: string, value: string,
      copula: string | undefined, direction: string | undefined, particle: string | undefined, open: string | undefined, next: string | undefined, offset: number, whole: string,
    ) => {
      const isPassword = KOREAN_PASSWORD_LABEL.test(label);
      const isNamed = /[:=]/.test(separator);
      const isStated = isNamed || (copula !== undefined && direction === undefined);
      // 다음 이름이 바로 붙었으면 값은 거기서 끝난다. 짧게 잘린 값과 비밀로 보이지 않는 값은 이은 낱말로 다시 본다.
      const glued = gluedAfter(whole, offset + match.length, space);
      const isCut = glued !== undefined || next !== undefined;
      const runsOn = open !== undefined && !isCut && !/[.,;]$/.test(value);
      // 뒤에 다른 말이 이어지면 `비밀번호: 값 (임시)` 처럼 이름 뒤에 `:` 나 `=` 가 있을 때만 값으로 본다.
      if (runsOn && !isNamed) return match;
      const isAside = runsOn || particle !== undefined || (isCut && !isNamed);
      const trailing = isCut ? separatorsAtEnd(value) : trailingMarks(value);
      const secret = isCut ? value.slice(0, value.length - trailing.length) : value;
      const isSecret = (secret.length >= 4 && !(isCut && isMarkOnly(value)) && isSpokenSecret(secret, isPassword, isStated, isAside))
        || (isNamed && isAsciiWord(glued) && !isMarkOnly(value) && isSpokenSecret(value + glued, isPassword, isStated, true));
      if (!isSecret) return match;
      const rule: RedactionRule = isPassword ? 'PASSWORD' : label === '토큰' ? 'TOKEN' : 'CREDENTIAL';
      return `${label}${separator}${wrapper}${mark({ rule, value: value.slice(0, value.length - trailing.length) })}${trailing}`;
    })
    .replace(ENGLISH_PASSWORD, (match: string, prefix: string, quote: string, value: string, open: string | undefined, next: string | undefined, offset: number, whole: string) => {
      const glued = gluedAfter(whole, offset + match.length, space);
      const isCut = glued !== undefined || next !== undefined;
      const isAside = isCut ? !prefix.includes(':') : open !== undefined && !/[.,;!]$/.test(value);
      const isSecret = (value.length >= 6 && isEnglishPassword(value, isAside))
        || (isAsciiWord(glued) && !isMarkOnly(value) && isEnglishPassword(value + glued, true));
      if (!isSecret) return match;
      const tail = isCut ? separatorsAtEnd(value) : /[.,;)]+$/.exec(value)?.[0] ?? '';
      return `${prefix}${quote}${mark({ rule: 'PASSWORD', value: value.slice(0, value.length - tail.length) })}${tail}`;
    });
}

export function redactMatches(text: string, rules: Array<[RedactionRule, RegExp]>, mark: Mark): string {
  return rules.reduce((current, [rule, pattern]) => current.replace(pattern, (...args: unknown[]) => {
    const groups = args.at(-1);
    const lead = typeof groups === 'object' && groups !== null ? (groups as Record<string, string>).lead ?? '' : '';
    return `${lead}${mark({ rule, value: String(args[0]).slice(lead.length) })}`;
  }), text);
}

function redactJwt(text: string, mark: Mark): string {
  let result = '';
  let done = 0;
  THREE_PARTS.lastIndex = 0;
  for (let found = THREE_PARTS.exec(text); found; found = THREE_PARTS.exec(text)) {
    const [match, first = ''] = found;
    const escaped = /^[nrt]eyJ/.test(first) && text.charAt(found.index - 1) === '\\';
    const at = escaped ? 1 : first.search(/(?<=^|-)eyJ[\w-]{8}/);
    if (at < 0) {
      // `이름.<토큰>` 의 토큰은 둘째 마디에서 시작한다.
      THREE_PARTS.lastIndex = found.index + first.length + 1;
      continue;
    }
    result += `${text.slice(done, found.index + at)}${mark({ rule: 'TOKEN', value: match.slice(at) })}`;
    done = found.index + match.length;
  }
  return result + text.slice(done);
}

const noMore: ReplaceNumbers = (text) => text;

/** 글 하나를 가린다. 가린 자리에 무엇을 적을지는 mark 가, 더 가릴 번호는 replaceMore 가 정한다. */
export function redactWith(value: string, mark: Mark, replaceMore = noMore): string {
  const spaced = redactMatches(value, [['PRIVATE_KEY_MATERIAL', PRIVATE_KEY_BLOCK]], mark);
  const joined = joinNumbers(spaced, replaceMore);
  const { text: split, space } = splitBeforeNames(joined, spaced);
  const isJoined = joined !== spaced;
  const withoutSpace = (part: string): string => space ? part.replaceAll(space, '') : part;
  const markSplit: Mark = isJoined || space ? (found) => mark({ ...found, value: withoutSpace(splitNumbers(found.value)) }) : mark;
  const text = replaceMore(redactJoined(split, markSplit, space), (number, rule) => markSplit({ rule, value: number }));
  return withoutSpace(isJoined ? redactMatches(text, [['PHONE', PART_OF_NUMBER]], markSplit) : text);
}

function redactJoined(value: string, mark: Mark, space: string): string {
  let text = redactSecretMaps(value, mark);
  text = redactAssignments(text, mark);
  text = redactCredentialsInCommands(text, mark, space);
  text = redactSentences(text, mark, space);
  text = text.replace(BEARER_VALUE, (match: string, prefix: string, token: string, offset: number, whole: string) =>
    /\d/.test(BEARER_TOKEN.exec(token + (gluedAfter(whole, offset + match.length, space) ?? ''))?.[0] ?? '') ? `${prefix}${mark({ rule: 'TOKEN', value: token })}` : match);
  text = text.replace(LABELED_RESIDENT_NUMBER, (match: string, label: string) =>
    `${label}${mark({ rule: 'CREDENTIAL', value: match.slice(label.length) })}`);
  return redactShapes(text, mark);
}

/** 이름이 없어도 모양만으로 아는 값을 바꾼다. */
function redactShapes(value: string, mark: Mark): string {
  const beforeHex = redactMatches(value, [['CREDENTIAL', RESIDENT_NUMBER], ...STANDALONE_RULES], mark);
  const text = beforeHex.replace(HEX_VALUE, (match: string, offset: number) =>
    match.length === 40 && COMMIT_CONTEXT.test(beforeHex.slice(Math.max(0, offset - 16), offset))
      ? match : mark({ rule: 'HIGH_ENTROPY_SECRET', value: match }));
  return redactMatches(redactJwt(redactMatches(text, [['API_KEY', KEY_BY_PREFIX]], mark), mark), TRAILING_RULES, mark);
}

export function redactString(value: string, counts: RedactionCounts, replaceMore = noMore): string {
  return redactWith(value, countingMark(counts), replaceMore);
}

/** 이름과 식별자에 쓰는 규칙. 모양만으로 토큰인 줄 아는 값과 `password=값` 처럼 이름을 함께 적은 값만 바꾼다. */
export function redactIdentifier(value: string, counts: RedactionCounts = new Map()): string {
  const mark = countingMark(counts);
  const known = redactMatches(value, [['PRIVATE_KEY_MATERIAL', PRIVATE_KEY_BLOCK], ...STANDALONE_RULES], mark);
  // `sk-learn-platform-demo`, `pk_table_index` 처럼 낱말을 이은 이름은 키가 아니다.
  const text = (hasNamedSecret(known) ? redactAssignments(known, mark) : known).replace(KEY_BY_PREFIX, (match: string) =>
    /[A-Za-z0-9]{16}/.test(match) && /\d/.test(match) ? mark({ rule: 'API_KEY', value: match }) : match);
  return redactJwt(text, mark);
}

/** 칸의 이름과 값을 바꾼다. 바꾼 이름이 겹치면 순서를 붙여 칸을 잃지 않는다. */
export function mapEntries(value: object, rename: (key: string) => string, change: (item: unknown, key: string) => unknown): unknown {
  const names = new Set<string>();
  return Object.fromEntries(Object.entries(value).map(([key, item], index) => {
    const renamed = rename(key);
    let name = renamed;
    for (let number = index; names.has(name); number += 1) name = `${renamed}#${number}`;
    names.add(name);
    return [name, change(item, key)];
  }));
}

function keyRuleFor(key: string, value: unknown): RedactionRule | undefined {
  if (NON_SECRET_CONTROL_KEYS.has(key) || value === undefined) return undefined;
  const exact = KEY_RULES.find(([pattern]) => pattern.test(key))?.[1];
  if (exact) return exact;
  if ((typeof value !== 'string' && typeof value !== 'number') || value === '') return undefined;
  const normalized = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/-/g, '_').toLowerCase();
  if (/(?:^|_)pass$/.test(normalized)) {
    return typeof value === 'string' && looksLikePassword(value) && !isCheckResult(value) ? 'PASSWORD' : undefined;
  }
  const rule = NORMALIZED_KEY_RULES.find(([pattern]) => pattern.test(normalized))?.[1];
  if (rule && typeof value === 'string' && isPlainField(normalized.replace(/token$/, ''), value, rule)) return undefined;
  if (rule === 'TOKEN' && typeof value === 'number' && isCountPrefix(normalized.replace(/token$/, ''))) return undefined;
  if (/(?:^|_)pwd$/.test(normalized) && typeof value === 'string' && /^(?:~?\/|[A-Za-z]:\\)/.test(value)) return undefined;
  return rule;
}

export function redactValue(value: unknown, counts: RedactionCounts, key?: string, replaceMore = noMore): unknown {
  const keyRule = key ? keyRuleFor(key, value) : undefined;
  if (keyRule) {
    return countingMark(counts)({ rule: keyRule, value: '' });
  }
  if (typeof value === 'string') {
    return key && IDENTIFIER_KEY.test(key) ? redactIdentifier(value, counts) : redactString(value, counts, replaceMore);
  }
  if (Array.isArray(value)) return value.map((item) => redactValue(item, counts, undefined, replaceMore));
  if (typeof value === 'object' && value !== null) {
    return mapEntries(value, (name) => redactIdentifier(name, counts), (item, name) => redactValue(item, counts, name, replaceMore));
  }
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
