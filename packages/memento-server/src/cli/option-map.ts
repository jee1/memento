/**
 * CLI 옵션 → MCP 도구 인자 변환
 * 명세: REQ-TOOL-1. 서브커맨드별 --key val → params 매핑 (inputSchema 기반)
 */

import { readFileSync } from 'fs';

/** agent 분기용: argv[2..]에서 글로벌 옵션 쌍 제거 (agent-ask.ts와 동일 규칙). */
export function stripGlobalCliArgs(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === '--db-path' || arg === '--env-file' || arg === '--config-dir') {
      if (argv[i + 1]) i++;
      continue;
    }
    out.push(arg);
  }
  return out;
}

/** argv[3..] 구간에서 --key value 쌍 파싱. 쉼표 구분 문자열은 배열로 변환. */
export function parseArgvToParams(argv: string[]): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  let i = 0;
  while (i < argv.length) {
    const arg = argv[i];
    if (arg === undefined) {
      i += 1;
      continue;
    }
    if (arg.startsWith('--') && arg.length > 2) {
      const key = arg.slice(2).replace(/-/g, '_');
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        params[key] = true;
        i += 1;
        continue;
      }
      const raw = next;
      if (raw === 'true') params[key] = true;
      else if (raw === 'false') params[key] = false;
      else if (raw.includes(',') && !raw.startsWith('"') && !raw.startsWith("'")) {
        params[key] = raw.split(',').map((s) => s.trim()).filter(Boolean);
      } else if (Number.isFinite(Number(raw))) {
        params[key] = Number(raw);
      } else {
        params[key] = raw;
      }
      i += 2;
      continue;
    }
    i += 1;
  }
  return params;
}

export type OptionKind =
  | 'string'
  | 'number'
  | 'boolean'
  | 'list'
  | 'stringOrList'
  | 'jsonArray'
  | 'jsonObject';

type ToolCommand = 'recall' | 'remember' | 'forget' | 'memory_injection';

/** 커맨드별 허용 옵션. 키는 언더스코어 표기. 도구 inputSchema 에 칸이 늘면 여기도 늘린다(spec 이 검사). */
export const TOOL_OPTIONS: Record<ToolCommand, Record<string, OptionKind>> = {
  recall: {
    query: 'string',
    type: 'string',
    key: 'string',
    agent_id: 'string',
    memory_types: 'list',
    tags: 'list',
    privacy_scope: 'list',
    time_from: 'string',
    time_to: 'string',
    pinned: 'boolean',
    importance_min: 'number',
    importance_max: 'number',
    has_reflection_notes: 'boolean',
    workflow_name: 'string',
    skill_name: 'string',
    match_trigger_conditions: 'boolean',
    context: 'jsonObject',
    trigger_context: 'jsonObject',
    return_format: 'string',
    limit: 'number',
    vector_weight: 'number',
    text_weight: 'number',
    enable_hybrid: 'boolean',
    include_metadata: 'boolean',
    include_score_breakdown: 'boolean',
    provider_filter: 'list',
    auto_set_anchor: 'boolean',
    include_neighbors: 'boolean',
    neighbors_limit: 'number',
    neighbors_per_item: 'number',
    neighbors_similarity_threshold: 'number',
    version_filter: 'string',
    version_series_id: 'string',
    version_number: 'number',
    include_version_chain: 'boolean',
    include_superseded: 'boolean',
    include_diff_with: 'string',
    owner_id: 'stringOrList',
    process_id: 'stringOrList',
    session_id: 'stringOrList',
    project_id: 'string',
  },
  remember: {
    content: 'string',
    content_file: 'string',
    type: 'string',
    record: 'jsonObject',
    key: 'string',
    value: 'string',
    always_load: 'boolean',
    immutable: 'boolean',
    task_goal: 'string',
    steps: 'string',
    reflection_notes: 'string',
    workflow_name: 'string',
    skill_name: 'string',
    trigger_conditions: 'string',
    memory_id: 'string',
    update_mode: 'string',
    expected_version: 'number',
    tags: 'list',
    importance: 'number',
    source: 'string',
    privacy_scope: 'string',
    owner_id: 'string',
    process_id: 'string',
    session_id: 'string',
    project_id: 'string',
    num_times: 'number',
    last_mentioned_at: 'string',
    source_session_id: 'string',
    confidence: 'number',
    attachments: 'jsonArray',
  },
  forget: {
    id: 'string',
    memory_id: 'string',
    batch: 'list',
    hard: 'boolean',
    reason: 'string',
    confirm: 'boolean',
  },
  memory_injection: {
    query: 'string',
    token_budget: 'number',
    max_memories: 'number',
    memory_types: 'list',
    importance_threshold: 'number',
    project_id: 'string',
    owner_id: 'stringOrList',
    include_project_brief: 'boolean',
  },
};

const BOOLEAN_WORDS = new Map([['true', true], ['false', false]]);

function isOptionToken(token: string): boolean {
  return token.startsWith('--');
}

/** 값 자리에서는 옵션 이름 꼴만 옵션으로 본다. `--- 제목`, `-- old` 같은 값이 옵션으로 오인되는 것을 막기 위함. */
function isOptionNameToken(token: string): boolean {
  return /^--[A-Za-z0-9_-]{1,40}(=|$)/.test(token);
}

/** 값 하나를 옵션 종류대로 해석한다. boolean 만 next 가 없을 수 있다. */
function parseValue(kind: Exclude<OptionKind, 'boolean'>, rawName: string, next: string): unknown {
  // 쉼표/숫자 변환 금지: 원문 그대로 유지
  if (kind === 'string') return next;
  if (kind === 'number') {
    const trimmed = next.trim();
    if (!trimmed || !Number.isFinite(Number(trimmed))) {
      throw new Error(`옵션 --${rawName} 는 숫자여야 합니다.`);
    }
    return Number(trimmed);
  }
  if (kind === 'list' || kind === 'stringOrList') {
    const items = next.split(',').map((s) => s.trim()).filter(Boolean);
    if (items.length === 0) {
      throw new Error(`옵션 --${rawName} 에는 값이 필요합니다.`);
    }
    return kind === 'stringOrList' && items.length === 1 ? items[0] : items;
  }
  // JSON 파서 메시지에는 값이 섞이므로 버린다
  let parsed: unknown;
  try {
    parsed = JSON.parse(next);
  } catch {
    parsed = undefined;
  }
  if (kind === 'jsonArray') {
    if (!Array.isArray(parsed)) throw new Error(`옵션 --${rawName} 는 JSON 배열이어야 합니다.`);
  } else if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`옵션 --${rawName} 는 JSON 객체여야 합니다.`);
  }
  return parsed;
}

/** 옵션 토큰에서 이름을 꺼낸다. 표에 없는 이름과 --name=값 꼴은 throw. */
function readOptionName(arg: string, command: ToolCommand): { rawName: string; name: string } {
  const eq = arg.indexOf('=');
  const rawName = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
  // 옵션 이름 꼴이 아니면 기억 본문일 수 있어 에코하지 않는다
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(rawName)) {
    throw new Error(`알 수 없는 옵션이 있습니다 (${command}).`);
  }
  // 받아 두면 = 뒤의 값이 버려지고 다음 인자가 값이 된다
  if (eq >= 0) {
    throw new Error(`--${rawName}=값 꼴은 지원하지 않습니다. --${rawName} <값> 으로 쓰세요.`);
  }
  const name = rawName.replace(/-/g, '_');
  if (!Object.hasOwn(TOOL_OPTIONS[command], name)) {
    throw new Error(`알 수 없는 옵션: --${rawName} (${command})`);
  }
  return { rawName, name };
}

/**
 * 커맨드 테이블 기반 엄격 파싱.
 * 알 수 없는 옵션/인자, 중복, 타입 불일치는 즉시 throw — 조용히 유실되는 것을 막기 위함.
 */
function parseStrict(argv: string[], command: ToolCommand): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  let i = 0;
  while (i < argv.length) {
    const arg = argv[i];
    if (arg === undefined) {
      i += 1;
      continue;
    }
    if (!isOptionToken(arg)) {
      // 버리면 따옴표 없는 값이 잘려 저장된다. 원문은 에코하지 않는다.
      throw new Error(
        `알 수 없는 인자: 옵션 이름 없이 온 값이 있습니다 (${command}). 공백이 든 값은 따옴표로 감싸세요.`,
      );
    }
    const { rawName, name } = readOptionName(arg, command);
    if (Object.hasOwn(params, name)) {
      throw new Error(`옵션 --${rawName} 를 두 번 주었습니다.`);
    }
    const kind = TOOL_OPTIONS[command][name] as OptionKind;
    const next = argv[i + 1];
    const hasValue = next !== undefined && !isOptionNameToken(next);
    if (kind === 'boolean') {
      const word = hasValue ? BOOLEAN_WORDS.get(next) : true;
      if (word === undefined) {
        throw new Error(`옵션 --${rawName} 는 true 또는 false 입니다.`);
      }
      params[name] = word;
    } else {
      if (!hasValue) {
        throw new Error(`옵션 --${rawName} 에는 값이 필요합니다.`);
      }
      params[name] = parseValue(kind, rawName, next);
    }
    i += hasValue ? 2 : 1;
  }
  return params;
}

/** recall: query 필수, limit 등 선택. MCP inputSchema와 동일 키. */
export function recallParams(argv: string[]): Record<string, unknown> {
  const p = parseStrict(argv, 'recall');
  if (typeof p.limit !== 'number') p.limit = 10;
  return p;
}

/** remember: content_file 은 CLI 전용이라 읽어서 content 로 바꾼다. */
export function rememberParams(argv: string[]): Record<string, unknown> {
  const p = parseStrict(argv, 'remember');
  const contentFile = p.content_file;
  delete p.content_file;
  if (typeof p.content === 'string' && typeof contentFile === 'string') {
    throw new Error('--content 와 --content-file 은 함께 쓸 수 없습니다.');
  }
  if (typeof contentFile === 'string') {
    if (!contentFile.trim()) {
      throw new Error('옵션 --content-file 에는 값이 필요합니다.');
    }
    p.content = readFileSync(contentFile, 'utf8');
  }
  return p;
}

/** forget: --memory-id가 있으면 --id보다 우선하며 id로 전송. */
export function forgetParams(argv: string[]): Record<string, unknown> {
  const p = parseStrict(argv, 'forget');
  if (typeof p.memory_id === 'string') {
    p.id = p.memory_id;
  }
  delete p.memory_id;
  return p;
}

/** memory_injection: query 필수, token_budget, max_memories, memory_types, importance_threshold. */
export function memoryInjectionParams(argv: string[]): Record<string, unknown> {
  return parseStrict(argv, 'memory_injection');
}
