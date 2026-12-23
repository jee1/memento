/**
 * 에이전트 세션의 도구 기록에서 만든 기억(요약, 승격)이 첨부 글을 옮겨 담았는지 정한다 (#1937 spec 8.1).
 * 그 기억의 본문에는 첨부 글이 표시 없이 옮겨지고 요약은 길면 잘려서, 저장된 기록 전체를 본다.
 */
import type Database from 'better-sqlite3';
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

/** MCP 서버 이름은 사용자가 정한다. 메일이나 이슈 도구의 첨부 칸은 Memento 의 첨부가 아니라 도구 이름으로 가른다 */
const MEMORY_TOOL_NAME = /memento|(?:^|[_.:/-])(?:recall|remember|memory_injection|search_local|get_memory_neighbors)$/i;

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
  const memoryTools = records.filter((record) => record.toolName !== null && MEMORY_TOOL_NAME.test(record.toolName));
  return texts.some(holdsAttachmentLines)
    || memoryTools.some((record) => namesAttachmentField(record.payloadJson))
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
