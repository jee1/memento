/**
 * 에이전트 세션의 도구 기록에서 만든 기억(요약, 승격)이 첨부 글을 옮겨 담았는지 정한다 (#1937 spec 8.1).
 * 그 기억의 본문에는 첨부 글이 표시 없이 옮겨지고 요약은 길면 잘려서, 저장된 기록 전체를 본다.
 */
import type Database from 'better-sqlite3';
import { TOOL_ACCESS } from '../../../tools/tool-access.js';
import {
  anyAttachmentMemory,
  holdsAttachmentLines,
  markFromAttachment,
  namesAttachmentField,
  namesAttachmentMemory,
} from '../../../shared/utils/attachment-egress.js';

interface ToolRecord {
  toolName: string | null;
  payloadJson: string;
}

/**
 * MCP 서버 이름은 사용자가 정해서, 이름에 memento 가 없으면 끝이 등록된 도구 이름인지로 가른다.
 * 메일이나 이슈 도구의 첨부 칸은 Memento 의 첨부가 아니다
 */
function isMemoryTool(toolName: string | null): boolean {
  if (toolName === null) return false;
  const name = toolName.toLowerCase();
  return name.includes('memento')
    || Object.keys(TOOL_ACCESS).some((own) => name === own || (name.endsWith(own) && /[_.:/-]/.test(name.charAt(name.length - own.length - 1))));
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
];
/** 비지 않은 첨부 칸이나 첨부라는 이름. 명령에는 JSON 이 아닌 꼴로도 적힌다 */
const NAMES_ATTACHMENTS = /attachments(?!\\{0,8}["'`]?\s{0,8}(?::=?|=)\s{0,8}(?:null|None|undefined|\[\s{0,8}\]))/;

/**
 * 기억 도구가 아닌 도구로 첨부를 넣었는가. 실패했거나 출력을 버리면 기억 id 가 남지 않아 부른 자취로 안다. 애매하면 넣었다고 본다.
 * 본문을 파일로 써 두고 보내면 첨부가 다른 기록에 있다. 그때 메일이나 이슈 같은 MCP 도구의 첨부는 세지 않는다
 */
function putsAttachmentByCommand(records: readonly ToolRecord[]): boolean {
  const calls = new Set(records.filter((record) =>
    !isMemoryTool(record.toolName) && REMEMBER_CALLS.some((pattern) => pattern.test(record.payloadJson))));
  return calls.size > 0 && records.some((record) =>
    (calls.has(record) || (record.toolName !== null && !/^mcp/i.test(record.toolName))) && NAMES_ATTACHMENTS.test(record.payloadJson));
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
  return texts.some(holdsAttachmentLines)
    || memoryTools.some((record) => namesAttachmentField(record.payloadJson))
    || putsAttachmentByCommand(records)
    || namesAttachmentMemory(db, texts)
    // 무엇을 읽었는지 지워졌다. 첨부 기억이 있는 설치면 그것을 읽었다고 본다
    || (memoryTools.some((record) => wasEmptied(record.payloadJson)) && anyAttachmentMemory(db));
}

export function sessionRecordOrigin(db: Database.Database, sessionId: string, origin: Record<string, unknown>): string {
  const records = db
    .prepare('SELECT tool_name AS toolName, payload_json AS payloadJson FROM agent_observation WHERE session_id = ? AND payload_json IS NOT NULL')
    .all(sessionId) as ToolRecord[];
  return markFromAttachment(JSON.stringify(origin), recordsHoldAttachmentText(db, records));
}
