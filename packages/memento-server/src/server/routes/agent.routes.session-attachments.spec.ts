/** 도구 기록이 클라이언트와 같은 처리(비밀 가리기, 크기 줄이기)를 거친 뒤에도 세션 요약에 첨부에서 왔다는 표시가 남는다 (#1937) */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentLifecycleService, AgentSessionSummaryService, SqliteAgentIntegrationRepository } from '@memento/core';
import { hardDeleteMemoryItem } from '@memento/core/domains/forgetting/index.js';
import { memoryCarriesAttachmentText } from '@memento/core/shared/utils/attachment-egress.js';
import { cleanupTestDatabase, setupTestDatabase, type TestDatabaseContext } from '../test/helpers/test-database.js';
import { prepareEvent } from './agent.routes.events.js';

const QUOTED = '회의에서 파란 주전자를 샀다고 했다';
const LONG = `${QUOTED} ${'가나다라 '.repeat(4000)}`;
let ctx: TestDatabaseContext;

beforeEach(async () => { ctx = await setupTestDatabase(); });
afterEach(async () => { await cleanupTestDatabase(ctx); });

function insert(id: string, origin: unknown): void {
  ctx.db.prepare(`INSERT INTO memory_item (id, type, content, origin_source) VALUES (?, 'episodic', ?, ?)`).run(id, QUOTED, JSON.stringify(origin));
}

type Call = [tool: string, input: unknown, output: unknown];

/** 도구들을 차례로 부르고 끝난 세션의 요약이 첨부에서 왔다고 적혔는가 */
function sessionMarked(calls: Call[], beforeStop: () => void = () => undefined): boolean {
  const repository = new SqliteAgentIntegrationRepository(ctx.db);
  const lifecycle = new AgentLifecycleService(repository, {}, new AgentSessionSummaryService(repository));
  const now = new Date().toISOString();
  const send = (sequence_no: number, event_type: string, payload: unknown) => lifecycle.capture(prepareEvent({
    contract_version: 1, event_id: `e${sequence_no}`, event_type, occurred_at: now, adapter_name: 'claude-code', adapter_version: '1.0.0',
    session_id: 's1', sequence_no, scope: {}, payload,
  }));
  send(0, 'SESSION_START', { client_version: '1.0.0' });
  calls.forEach(([tool_name, input, output], index) => send(index + 1, 'TOOL_RESULT', { tool_name, outcome: 'success', input, output }));
  beforeStop();
  send(calls.length + 1, 'STOP', { outcome: 'completed', summary: QUOTED });
  const summary = ctx.db.prepare(`SELECT id, content FROM memory_item WHERE source = 'agent_session_summary'`).get() as { id: string; content: string };
  expect(summary.content).toContain(QUOTED);
  return memoryCarriesAttachmentText(ctx.db, summary.id);
}

const summaryMarked = (tool: string, input: unknown, output: unknown, beforeStop?: () => void) => sessionMarked([[tool, input, output]], beforeStop);

const recalled = (id: string, content: string) => [{ type: 'text', text: JSON.stringify({ items: [{ memory_id: id, content }] }) }];
const RECALL = 'mcp__memento__recall';

describe('첨부 기억이 있는 설치', () => {
  beforeEach(() => {
    insert('mem_1766000000000_abc123def', { tool: 'remember', context: { from_attachment: true } });
    insert('mem_1766000000001_plain1234', { tool: 'remember' });
  });

  it.each([
    ['짧은 결과', recalled('mem_1766000000000_abc123def', QUOTED), true],
    ['32KB 를 넘는 결과', recalled('mem_1766000000000_abc123def', LONG), true],
    ['32KB 를 넘는 글 결과', JSON.stringify(recalled('mem_1766000000000_abc123def', LONG)), true],
    ['보통 기억의 짧은 결과', recalled('mem_1766000000001_plain1234', QUOTED), false],
  ])('recall 의 %s', (_name, output, marked) => {
    expect(summaryMarked(RECALL, { query: '주전자' }, output)).toBe(marked);
  });

  it('읽은 첨부 기억이 세션이 끝나기 전에 영구 삭제돼도 표시한다', () => {
    const forget = (id: string) => () => {
      expect(hardDeleteMemoryItem(ctx.db, id, { reason: '시험', policy: 'manual' } as never, { force: true })).toBe(true);
    };
    const id = 'mem_1766000000000_abc123def';
    expect(summaryMarked(RECALL, { query: '주전자' }, recalled(id, QUOTED), forget(id))).toBe(true);
  });

  it('하나뿐인 첨부 기억을 큰 결과로 읽은 뒤 영구 삭제해도 표시한다', () => {
    const id = 'mem_1766000000000_abc123def';
    expect(summaryMarked(RECALL, { query: '주전자' }, recalled(id, LONG), () => {
      hardDeleteMemoryItem(ctx.db, id, { reason: '시험', policy: 'manual' } as never, { force: true });
    })).toBe(true);
  });

  it('읽은 보통 기억이 영구 삭제되면 표시하지 않는다', () => {
    const id = 'mem_1766000000001_plain1234';
    expect(summaryMarked(RECALL, { query: '주전자' }, recalled(id, QUOTED), () => {
      hardDeleteMemoryItem(ctx.db, id, { reason: '시험', policy: 'manual' } as never, { force: true });
    })).toBe(false);
  });

  it('다른 도구의 큰 결과는 표시하지 않는다', () => {
    expect(summaryMarked('Read', { file_path: 'a.txt' }, { content: LONG })).toBe(false);
  });
});

it.each([
  ['Memento 에 넣은 첨부', 'mcp__memento__remember', [{ path: 'a.jpg', description: QUOTED }], true],
  ['Memento 의 빈 첨부 칸', 'mcp__memento__remember', [], false],
  ['메일 도구의 첨부', 'mcp__mail__get_message', [{ name: 'a.pdf' }], false],
])('%s', (_name, tool, attachments, marked) => {
  expect(summaryMarked(tool, { content: 'x', attachments }, { ok: true })).toBe(marked);
});

const BODY = JSON.stringify({ content: 'x', attachments: [{ path: 'a.jpg', description: QUOTED }] });
it.each([
  ['실패한 HTTP 호출', { command: `curl -s "$BASE/tools/remember" -d '${BODY}'` }, { stderr: 'connection refused' }, true],
  ['출력을 버린 MCP 호출', { command: `curl -s "$BASE/mcp" -d '{"method":"tools/call","params":{"name":"remember","arguments":${BODY}}}' > /dev/null` }, {}, true],
  ['JSON 이 아닌 꼴로 적은 호출', { command: `python3 - <<'PY'\nclient.remember('x', attachments=[dict(path='a.jpg')])\nPY` }, {}, true],
  ['MCP Inspector 호출', { command: `inspector --cli "$URL" --method tools/call --tool-name remember --tool-arg 'attachments=[{"path":"a.jpg"}]'` }, {}, true],
  ['서버 이름을 따로 적은 명령줄 호출', { command: `mcp-cli call brain remember '${BODY}'` }, {}, true],
  ['중계 요청', { command: `relay '{"name":"brain__remember","arguments":${BODY}}'` }, {}, true],
  ['첨부 없는 호출', { command: `curl -s "$BASE/tools/remember" -d '{"content":"x"}'` }, { stderr: 'connection refused' }, false],
  ['첨부 칸이 빈 호출', { command: `curl -s "$BASE/tools/remember" -d '{"content":"x","attachments": []}'` }, {}, false],
  ['remember 를 부르지 않은 첨부', { command: `curl -s "$BASE/mail/send" -d '${BODY}'` }, {}, false],
])('셸에서 한 %s', (_name, input, output, marked) => {
  expect(summaryMarked('Bash', input, output)).toBe(marked);
});

const WRITE_BODY: Call = ['Write', { file_path: 'body.json', content: BODY }, {}];
const SEND_FILE: Call = ['Bash', { command: 'curl -s "$BASE/tools/remember" -d @body.json' }, { stderr: 'connection refused' }];
it.each<[string, Call[], boolean]>([
  ['본문을 파일로 쓰고 따로 보낸 세션', [WRITE_BODY, SEND_FILE], true],
  ['첨부가 든 파일만 쓴 세션', [WRITE_BODY], false],
  ['메일의 첨부를 읽고 첨부 없이 부른 세션', [['mcp__mail__get_message', { id: '1' }, { attachments: [{ name: 'a.pdf' }] }], SEND_FILE], false],
  ['첨부가 든 파일을 쓰고 기억 도구로 첨부 없이 넣은 세션', [WRITE_BODY, ['mcp__memento__remember', { content: 'x' }, { ok: true }]], false],
])('%s', (_name, calls, marked) => {
  expect(sessionMarked(calls)).toBe(marked);
});

it('메일 글에 remember 라는 낱말이 있어도 표시하지 않는다', () => {
  expect(summaryMarked('mcp__mail__get_message', { id: '1' }, { body: 'Please remember to sign.', attachments: [{ name: 'a.pdf' }] })).toBe(false);
});

it.each(['export', 'get_relations', 'procedural_diff'])('서버 이름에 memento 가 없어도 %s 의 32KB 를 넘는 결과를 알아본다', (name) => {
  insert('mem_1766000000000_abc123def', { tool: 'remember', context: { from_attachment: true } });
  expect(summaryMarked(`mcp__brain__${name}`, {}, { text: LONG })).toBe(true);
});

it('첨부 기억이 없는 설치에서는 큰 recall 결과도 표시하지 않는다', () => {
  insert('mem_1766000000001_plain1234', { tool: 'remember' });
  expect(summaryMarked(RECALL, { query: '주전자' }, recalled('mem_1766000000001_plain1234', LONG))).toBe(false);
});
