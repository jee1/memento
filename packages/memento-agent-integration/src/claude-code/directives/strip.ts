/**
 * 도구가 사람 발화 앞뒤에 붙이는 안내 묶음(안내문, 전달 메일 틀, 그림 표시)을 발화에서 떼어 낸다.
 * 규칙은 설정에서 온다. 규칙이 없거나 어느 규칙에도 걸리지 않으면 글을 그대로 돌려준다.
 * 사용자 글을 정규식으로 쓰지 않는다. 줄 단위 글자 비교만 쓴다.
 */

export interface StripRule {
  /** 줄 머리(앞 공백 제외)에서 이 글로 시작하면 묶음이 시작한다. */
  readonly open: string;
  /**
   * 묶음 끝 글. 시작한 줄 안에서 시작 글 뒤에 있으면 거기까지, 아니면 이 글로 끝나는 뒷줄(최대 MAX_BUNDLE_LINES 줄 안)까지 뗀다.
   * 못 찾으면 시작한 줄만 뗀다. null 이면 시작한 문단(빈 줄 앞)까지 뗀다.
   */
  readonly close: string | null;
  /** 참이면 시작글과 그 줄의 첫 끝글 사이가 숫자뿐일 때만 묶음으로 본다(`[Image #12]`). 아니면 그 줄은 사용자 글이라 건드리지 않는다. 설정으로는 못 쓰고 기본 규칙만 쓴다. */
  readonly numberedMarker?: boolean;
}

export interface StripResult {
  readonly text: string;
  readonly stripped: boolean;
}

/**
 * 설정 없이 쓰는 기본 규칙 (#1930). Claude Code 가 사람 글 앞에 붙이는 표시만 넣는다.
 * 이 PC 7일 발화에서 확인된 것은 `[Image #N]` 하나다. 붙여 넣은 글은 훅 문서상 펼쳐진 채 오고, 그 밖의 표시는 확인하지 못해 넣지 않았다.
 * `<task-notification>` 은 사람 글이 없는 알림이라 규칙이 아니라 접두사 검사가 통째로 건너뛴다.
 */
export const DEFAULT_STRIP_RULES: readonly StripRule[] = Object.freeze([Object.freeze({ open: '[Image #', close: ']', numberedMarker: true })]);

/**
 * `[Image #12]` 꼴인가: 시작글 뒤에서 첫 끝글까지 ASCII 숫자만 있고, 끝글 뒤가 줄 끝, 공백, 또는 다음 표시다.
 * `[Image #2](url)`, `[Image #3]의 설명` 처럼 끝글 뒤에 글자가 붙으면 사용자가 쓴 글로 본다. 정규식을 쓰지 않는다.
 */
function isNumberedMarker(line: string, from: number, open: string, close: string): boolean {
  const end = line.indexOf(close, from);
  if (end <= from) return false;
  for (let at = from; at < end; at += 1) {
    const code = line.charCodeAt(at);
    if (code < 48 || code > 57) return false;
  }
  const after = end + close.length;
  return after >= line.length || line[after] === ' ' || line[after] === '\t' || line.startsWith(open, after);
}

/** 코드 울타리 줄(``` 이나 ~~~ 로 시작)인가. 울타리 안의 줄은 사용자가 붙인 글이라 기본 규칙을 걸지 않는다. */
const isFence = (line: string): boolean => {
  const head = line.trimStart();
  return head.startsWith('```') || head.startsWith('~~~');
};

const RULE_SEPARATOR = '|';
const CLOSE_SEPARATOR = '=>';
// 끝글을 찾아볼 뒷줄 수. 이보다 먼 줄의 같은 글은 다른 묶음의 것으로 본다.
const MAX_BUNDLE_LINES = 300;

/**
 * `시작글` 또는 `시작글=>끝글` 을 `|` 로 이은 설정 값. 앞뒤 공백은 지운다. 시작 글이 비면 그 항목은 버린다.
 * `|` 와 `=>` 는 글에 쓸 수 없다.
 */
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

/** 시작한 줄(openedAt 번째)에서 시작해, 떼어 낼 마지막 줄 번호와 그 줄에서 남길 뒷부분을 돌려준다. */
function spanOf(lines: readonly string[], openedAt: number, afterOpen: number, rule: StripRule): { last: number; rest: string } {
  const first = lines[openedAt] ?? '';
  if (rule.close === null) {
    let last = openedAt;
    while (last + 1 < lines.length && (lines[last + 1] ?? '').trim() !== '') last += 1;
    return { last, rest: '' };
  }
  const inLine = first.indexOf(rule.close, afterOpen);
  if (inLine >= 0) return { last: openedAt, rest: first.slice(inLine + rule.close.length) };
  const limit = Math.min(lines.length - 1, openedAt + MAX_BUNDLE_LINES);
  // 같은 규칙의 묶음이 안에 또 열리면 그 끝글까지 짝을 맞춘다. 시작글과 끝글이 같으면(``` 같은 울타리) 짝을 세지 않는다.
  const nests = rule.open !== rule.close;
  let depth = 0;
  for (let at = openedAt + 1; at <= limit; at += 1) {
    const line = lines[at] ?? '';
    if (nests && line.trimStart().startsWith(rule.open)) depth += 1;
    if (!line.trimEnd().endsWith(rule.close)) continue;
    if (depth === 0) return { last: at, rest: '' };
    depth -= 1;
  }
  return { last: openedAt, rest: '' };
}

export function stripBundles(prompt: string, rules: readonly StripRule[]): StripResult {
  if (rules.length === 0) return { text: prompt, stripped: false };
  const lines = prompt.replace(/\r\n?/gu, '\n').split('\n');
  const kept: string[] = [];
  let stripped = false;
  let at = 0;
  let inFence = false;
  while (at < lines.length) {
    const line = lines[at] ?? '';
    const lead = line.length - line.trimStart().length;
    const rule = rules.find(
      (candidate) =>
        line.startsWith(candidate.open, lead) &&
        (!candidate.numberedMarker ||
          (!inFence && candidate.close !== null && isNumberedMarker(line, lead + candidate.open.length, candidate.open, candidate.close))),
    );
    if (!rule) {
      if (isFence(line)) inFence = !inFence;
      kept.push(line);
      at += 1;
      continue;
    }
    stripped = true;
    const { last, rest } = spanOf(lines, at, lead + rule.open.length, rule);
    // 같은 줄에서 끝글 뒤에 남은 글은 그 줄 자리에 두고 다시 규칙에 건다(`[Image #1][Image #2] 질문`).
    // 배열 가운데에 끼워 넣으면 줄 수에 대해 제곱으로 느려진다. 남은 글은 원래 줄보다 짧아 반복이 끝난다.
    if (rest.trim() !== '') {
      lines[last] = rest.trimStart();
      at = last;
    } else {
      at = last + 1;
    }
  }
  const text = kept.join('\n').replace(/\n{3,}/gu, '\n\n').trim();
  return { text, stripped };
}
