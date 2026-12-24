/**
 * 에이전트 세션의 도구 기록에서 만든 기억(요약, 승격)이 첨부 글을 옮겨 담았는지 정한다 (#1937 spec 8.1).
 * 그 기억의 본문에는 첨부 글이 표시 없이 옮겨지고 요약은 길면 잘려서, 저장된 기록 전체를 본다.
 */
import type Database from 'better-sqlite3';
import { TOOL_ACCESS } from '../../../tools/tool-access.js';
import {
  anyAttachmentMemory,
  holdsAttachmentLines,
  holdsLocationLine,
  markFromAttachment,
  namesAttachmentField,
  namesAttachmentMemory,
  opensInboxFile,
} from '../../../shared/utils/attachment-egress.js';

interface ToolRecord {
  toolName: string | null;
  payloadJson: string;
}

/** 다른 서버도 흔히 쓰는 이름. 서버 이름에 memento 가 있을 때만 기억 도구로 센다 */
const COMMON_TOOL_NAMES: ReadonlySet<string> = new Set<keyof typeof TOOL_ACCESS>(['export', 'feedback', 'forget', 'pin', 'unpin']);
const DISTINCT_TOOL_NAMES = Object.keys(TOOL_ACCESS).filter((name) => !COMMON_TOOL_NAMES.has(name));

/**
 * MCP 서버 이름은 사용자가 정해서, 이름에 memento 가 없으면 끝이 등록된 도구 이름인지로 가른다.
 * 메일이나 이슈 도구의 첨부 칸은 Memento 의 첨부가 아니다
 */
function isMemoryTool(toolName: string | null): boolean {
  if (toolName === null) return false;
  const name = toolName.toLowerCase();
  return name.includes('memento')
    || DISTINCT_TOOL_NAMES.some((own) => name === own || (name.endsWith(own) && /[_.:/-]/.test(name.charAt(name.length - own.length - 1))));
}

/** 셸이나 스크립트로 remember 를 부른 자취 */
const REMEMBER_CALLS = [
  // HTTP 주소, `client.remember`
  /[/.]remember(?!\w)/,
  // 도구 이름을 따옴표로 적은 요청. 중계 도구는 앞에 서버 이름을 붙인다
  /["'`](?:[\w.:/-]{1,64}(?:__|[:/.-]))?remember\\{0,8}["'`]/,
  /remember\w{0,30}\s{0,4}\(/,
  // 명령줄: `memento remember`, `--tool-name remember`, `call brain remember`
  /(?:memento|tool|name)[\W_]{1,4}remember/,
  /call(?:-tool)?[\s=]{1,4}(?:[\w-]{1,64}\s{1,4})?remember(?!\w)/,
  // 빌드한 명령줄: `node dist/cli.js remember`, 배열 꼴
  /cli\.js[\\"'`,\s]{1,8}remember(?![\w.-])/,
];
/** 비지 않은 첨부 칸. 명령에는 JSON 이 아닌 꼴로도 적히고 줄바꿈은 역슬래시와 n 으로 남는다. 폴더나 파일 이름에 든 낱말은 세지 않는다 */
const ATTACHMENT_FIELD = /attachments[\\"'`\]]{0,9}(?:\s|\\{1,8}[nrt]){0,64}(?::=?|\+?=)(?:\s|\\{1,8}[nrt]){0,64}[\\"'`]{0,8}(?!\[(?:\s|\\{1,8}[nrt]){0,64}\])[[{]/;

/** CLI 플래그와 값 사이에 오는 것. 셸의 공백, 줄 잇기, 따옴표와 배열 꼴의 쉼표 */
const FLAG_GAP = String.raw`(?:\s|\\{1,8}[nrt]|\\{1,8}(?![\\nrt])|["'\x60,=])`;
/** 값은 변수나 치환일 수 있어 빈 배열만 뺀다 */
// eslint-disable-next-line security/detect-non-literal-regexp -- 상수 조각만 잇는다
const CLI_ATTACHMENT = new RegExp(String.raw`--attachments${FLAG_GAP}{1,64}(?!\[${FLAG_GAP}{0,64}\])[^\s\\"'\x60,=]`);
/** `cli.js remember` 처럼 앞에 memento 가 없는 꼴. `remember-tool.ts` 같은 파일 이름은 아니다 */
const CLI_REMEMBER = /(?:(?<![\w-])|(?<=\\[nrt]))remember(?![\w.-])/;

/** 도구가 돌려준 글은 부른 것이 아니라서 호출의 자취는 입력에서만 찾는다 */
function inputOf(payloadJson: string): string {
  try {
    return JSON.stringify((JSON.parse(payloadJson) as { input?: unknown }).input ?? null);
  } catch {
    return payloadJson;
  }
}

/**
 * 기억 도구가 아닌 도구로 첨부를 넣었는가. 실패했거나 출력을 버리면 기억 id 가 남지 않아 부른 자취로 안다.
 * 본문을 파일로 써 두거나 읽어서 보내면 첨부가 다른 기록의 입력이나 결과에 있다. 그때 메일이나 이슈 같은 MCP 도구의 첨부는 세지 않는다
 */
function putsAttachmentByCommand(records: readonly ToolRecord[]): boolean {
  const byCli = records.some((record) => {
    if (isMemoryTool(record.toolName)) return false;
    const input = inputOf(record.payloadJson);
    return CLI_ATTACHMENT.test(input) && CLI_REMEMBER.test(input);
  });
  if (byCli) return true;
  const commands = records.filter((record) => !isMemoryTool(record.toolName));
  const calls = new Set(commands.filter((record) => {
    const input = inputOf(record.payloadJson);
    return REMEMBER_CALLS.some((pattern) => pattern.test(input));
  }));
  // 전역 옵션, 줄 잇기, 변수가 끼면 위 꼴에 안 걸려서, 명령 이름과 remember 가 함께 있으면 부른 자취로 본다
  const cliCalls = new Set(commands.filter((record) => {
    const input = inputOf(record.payloadJson);
    // `/remember-tool.ts` 처럼 파일 이름만 걸린 호출은 뺀다
    return CLI_REMEMBER.test(input) && (calls.has(record) || /memento|cli\.js/.test(input));
  }));
  return records.some((record) => {
    const sends = calls.has(record) || cliCalls.has(record) || (record.toolName !== null && !/^mcp/i.test(record.toolName));
    return sends && ((calls.size > 0 && ATTACHMENT_FIELD.test(record.payloadJson))
      || (cliCalls.size > 0 && CLI_ATTACHMENT.test(record.payloadJson)));
  });
}

/** 큰 기록은 저장하기 전에 input 을 빼고 output 을 비우거나 summary 만 남긴다 (agent-integration size-policy) */
function wasEmptied(payloadJson: string): boolean {
  let payload: { input?: unknown; output?: unknown };
  try {
    payload = JSON.parse(payloadJson) as typeof payload;
  } catch {
    return true;
  }
  if (payload.input !== undefined) return false;
  const { output } = payload;
  return output === undefined
    || (typeof output === 'object' && output !== null && Object.keys(output).every((key) => key === 'summary'));
}

function recordsHoldAttachmentText(db: Database.Database, records: readonly ToolRecord[]): boolean {
  const texts = records.map((record) => record.payloadJson);
  const memoryTools = records.filter((record) => isMemoryTool(record.toolName));
  return texts.some((text) => holdsAttachmentLines(text) || holdsLocationLine(text))
    || memoryTools.some((record) => namesAttachmentField(record.payloadJson))
    || putsAttachmentByCommand(records)
    || namesAttachmentMemory(db, texts)
    // 무엇을 읽었는지 지워졌거나 받는 폴더의 파일을 열었다. 첨부 기억이 있는 설치면 첨부를 읽었다고 본다
    || ((memoryTools.some((record) => wasEmptied(record.payloadJson)) || records.some((record) => opensInboxFile(inputOf(record.payloadJson)))) && anyAttachmentMemory(db));
}

export function sessionRecordOrigin(db: Database.Database, sessionId: string, origin: Record<string, unknown>): string {
  const records = db
    .prepare('SELECT tool_name AS toolName, payload_json AS payloadJson FROM agent_observation WHERE session_id = ? AND payload_json IS NOT NULL')
    .all(sessionId) as ToolRecord[];
  return markFromAttachment(JSON.stringify(origin), recordsHoldAttachmentText(db, records));
}
