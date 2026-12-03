/**
 * 도구가 사람 발화 앞뒤에 붙이는 안내 묶음(안내문, 전달 메일 틀, 그림 표시)을 발화에서 떼어 낸다.
 * 규칙은 설정에서 온다. 규칙이 없거나 어느 규칙에도 걸리지 않으면 글을 그대로 돌려준다.
 * 사용자 글을 정규식으로 쓰지 않는다. 글자 비교와 indexOf 만 쓴다.
 */

export interface StripRule {
  /** 줄 머리(앞 공백 제외)에서 이 글로 시작하면 묶음이 시작한다. */
  readonly open: string;
  /** 묶음 끝 글. 시작 글 뒤에서 처음 만나는 곳까지(끝 글 포함) 뗀다. null 이면 시작한 문단(빈 줄 앞)까지 뗀다. */
  readonly close: string | null;
}

export interface StripResult {
  readonly text: string;
  readonly stripped: boolean;
}

const RULE_SEPARATOR = '|';
const CLOSE_SEPARATOR = '=>';
const BLANK_LINE = /\n[ \t]*\n/u;

/** `시작글` 또는 `시작글=>끝글` 을 `|` 로 이은 설정 값. 시작 글이 비면 그 항목은 버린다. */
export function parseStripRules(raw: string | undefined): StripRule[] {
  const rules: StripRule[] = [];
  for (const entry of (raw ?? '').split(RULE_SEPARATOR)) {
    const at = entry.indexOf(CLOSE_SEPARATOR);
    const open = (at < 0 ? entry : entry.slice(0, at)).trim();
    if (open === '') continue;
    const close = at < 0 ? '' : entry.slice(at + CLOSE_SEPARATOR.length).trim();
    rules.push({ open, close: close === '' ? null : close });
  }
  return rules;
}

function paragraphEnd(text: string, from: number): number {
  const rest = text.slice(from);
  const blank = BLANK_LINE.exec(rest);
  return blank ? from + blank.index : text.length;
}

function spanEnd(text: string, rule: StripRule, afterOpen: number): number {
  if (rule.close !== null) {
    const at = text.indexOf(rule.close, afterOpen);
    if (at >= 0) return at + rule.close.length;
  }
  return paragraphEnd(text, afterOpen);
}

export function stripBundles(prompt: string, rules: readonly StripRule[]): StripResult {
  if (rules.length === 0) return { text: prompt, stripped: false };
  const kept: string[] = [];
  let stripped = false;
  let cursor = 0;
  while (cursor < prompt.length) {
    const lineEnd = prompt.indexOf('\n', cursor);
    const end = lineEnd < 0 ? prompt.length : lineEnd + 1;
    const line = prompt.slice(cursor, end);
    const lead = line.length - line.trimStart().length;
    const rule = rules.find((candidate) => line.startsWith(candidate.open, lead));
    if (!rule) {
      kept.push(line);
      cursor = end;
      continue;
    }
    stripped = true;
    cursor = spanEnd(prompt, rule, cursor + lead + rule.open.length);
    while (prompt[cursor] === ' ' || prompt[cursor] === '\t') cursor += 1;
  }
  return { text: kept.join('').trim(), stripped };
}
