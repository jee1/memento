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
  const summary = ctx.db.prepare(`SELECT id, content FROM memory_item WHERE source = 'agent_session_summary' ORDER BY rowid DESC LIMIT 1`).get() as { id: string; content: string };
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
  ['도우미 함수 호출', { command: `node -e 'rememberWith(client, { attachments: [{ path: "a.jpg" }] })'` }, {}, true],
  ['memento 명령줄 호출', { command: `memento remember --attachments='[{"path":"a.jpg"}]'` }, {}, true],
  ['memento 명령줄 호출, 공백 꼴', { command: `memento remember --content x --attachments '[{"path":"a.jpg"}]' > /dev/null` }, {}, true],
  ['memento 명령줄의 빈 첨부, 공백 꼴', { command: `memento remember --content x --attachments '[]'` }, {}, false],
  ['빌드한 cli.js 호출', { command: `node packages/memento-server/dist/cli.js remember --content x --attachments '[{"path":"a.jpg"}]' > /dev/null` }, {}, true],
  ['전역 옵션을 앞에 둔 명령줄 호출', { command: `memento --config-dir d remember --content x --attachments '[{"path":"a.jpg"}]' > /dev/null` }, {}, true],
  ['첨부를 변수로 준 명령줄 호출', { command: `memento remember --content x --attachments "$ATT" > /dev/null` }, {}, true],
  ['줄을 이어 쓴 명령줄 호출', { command: `node dist/cli.js \\\n  remember --attachments \\\n  "$ATT"` }, {}, true],
  ['배열 꼴 명령줄 호출', { command: `node -e 'execFileSync("node", ["cli.js","remember","--attachments","[{\\"path\\":\\"a.jpg\\"}]"])'` }, {}, true],
  ['배열 꼴의 빈 첨부', { command: `node -e 'execFileSync("node", ["cli.js","remember","--attachments","[]"])'` }, {}, false],
  ['remember 도구 파일을 찾는 명령', { command: `grep -n -- --attachments src/remember-tool.ts` }, {}, false],
  ['칸에 따로 넣은 호출', { command: `python3 - <<'PY'\nbody["attachments"] = [{"path": "a.jpg"}]\npost(B + "/tools/remember", json=body)\nPY` }, {}, true],
  ['있는 본문에 덧붙인 호출', { command: `jq '.attachments += [{path:"a.jpg"}]' b.json | curl "$BASE/tools/remember" -d @-` }, {}, true],
  ['칸과 값 사이에 줄을 바꾼 호출', { command: `curl "$BASE/tools/remember" -d '{"attachments":\n            [{"path":"a.jpg"}]}'` }, {}, true],
  ['따옴표로 감싼 빈 첨부 호출', { command: `memento remember --attachments='[]'` }, {}, false],
  ['빈 첨부 칸에서 줄을 바꾼 호출', { command: `curl "$BASE/tools/remember" -d '{"attachments": [\n            ]}'` }, {}, false],
  ['첨부 없는 호출', { command: `curl -s "$BASE/tools/remember" -d '{"content":"x"}'` }, { stderr: 'connection refused' }, false],
  ['첨부 칸이 빈 호출', { command: `curl -s "$BASE/tools/remember" -d '{"content":"x","attachments": []}'` }, {}, false],
  ['remember 를 부르지 않은 첨부', { command: `curl -s "$BASE/mail/send" -d '${BODY}'` }, {}, false],
])('셸에서 한 %s', (_name, input, output, marked) => {
  expect(summaryMarked('Bash', input, output)).toBe(marked);
});

const WRITE_BODY: Call = ['Write', { file_path: 'body.json', content: BODY }, {}];
const SEND_FILE: Call = ['Bash', { command: 'curl -s "$BASE/tools/remember" -d @body.json' }, { stderr: 'connection refused' }];
const SEND_QUIETLY: Call = ['Bash', { command: 'curl -s "$BASE/tools/remember" -d @body.json > /dev/null' }, {}];
it.each<[string, Call[], boolean]>([
  ['본문을 파일로 쓰고 따로 보낸 세션', [WRITE_BODY, SEND_FILE], true],
  ['본문 파일을 읽고 출력을 버려 보낸 세션', [['Read', { file_path: 'body.json' }, { content: BODY }], SEND_QUIETLY], true],
  ['본문 파일을 셸로 읽고 출력을 버려 보낸 세션', [['Bash', { command: 'cat body.json' }, { stdout: BODY }], SEND_QUIETLY], true],
  ['중계하는 MCP 도구 한 번으로 넣은 세션', [['mcp__gateway__run', { name: 'brain__remember', arguments: { attachments: [{ path: 'a.jpg' }] } }, {}]], true],
  ['감싼 스크립트에 첨부를 넘긴 세션', [['Write', { file_path: 's.sh', content: 'memento remember "$@" > /dev/null' }, {}], ['Bash', { command: `sh s.sh --content x --attachments '[{"path":"a.jpg"}]'` }, {}]], true],
  ['cli.js 를 감싼 스크립트에 첨부를 넘긴 세션', [['Write', { file_path: 's.sh', content: 'node dist/cli.js remember "$@" > /dev/null' }, {}], ['Bash', { command: `sh s.sh --content x --attachments '[{"path":"a.jpg"}]'` }, {}]], true],
  ['인자 파일로 첨부를 넘긴 세션', [['Read', { file_path: 'args' }, { content: `--content x --attachments '[{"path":"a.jpg"}]'` }], ['Bash', { command: 'xargs memento remember < args > /dev/null' }, {}]], true],
  ['전역 옵션을 앞에 둔 스크립트에 첨부를 넘긴 세션', [['Write', { file_path: 's.sh', content: 'memento --config-dir d remember "$@" > /dev/null' }, {}], ['Bash', { command: `sh s.sh --content x --attachments '[{"path":"a.jpg"}]'` }, {}]], true],
  ['빌드한 명령줄에 전역 옵션을 둔 스크립트에 첨부를 넘긴 세션', [['Write', { file_path: 's.sh', content: 'node dist/cli.js --config-dir d remember "$@" > /dev/null' }, {}], ['Bash', { command: `sh s.sh --content x --attachments '[{"path":"a.jpg"}]'` }, {}]], true],
  ['줄을 이어 부르는 스크립트에 첨부를 넘긴 세션', [['Write', { file_path: 's.sh', content: 'node dist/cli.js \\\n  remember "$@" > /dev/null' }, {}], ['Bash', { command: `sh s.sh --content x --attachments '[{"path":"a.jpg"}]'` }, {}]], true],
  ['명령을 변수에 담은 스크립트에 첨부를 넘긴 세션', [['Write', { file_path: 's.sh', content: 'M="node dist/cli.js"\n$M remember "$@" > /dev/null' }, {}], ['Bash', { command: `sh s.sh --content x --attachments '[{"path":"a.jpg"}]'` }, {}]], true],
  ['첨부가 든 파일만 쓴 세션', [WRITE_BODY], false],
  ['메일의 첨부를 읽고 첨부 없이 부른 세션', [['mcp__mail__get_message', { id: '1' }, { attachments: [{ name: 'a.pdf' }] }], SEND_FILE], false],
  ['첨부가 든 파일을 쓰고 기억 도구로 첨부 없이 넣은 세션', [WRITE_BODY, ['mcp__memento__remember', { content: 'x' }, { ok: true }]], false],
])('%s', (_name, calls, marked) => {
  expect(sessionMarked(calls)).toBe(marked);
});

it('메일 글에 remember 라는 낱말이 있어도 표시하지 않는다', () => {
  expect(summaryMarked('mcp__mail__get_message', { id: '1' }, { body: 'Please remember to sign.', attachments: [{ name: 'a.pdf' }] })).toBe(false);
});

it.each([
  ['mcp__brain__recall', true],
  ['mcp__brain__get_relations', true],
  ['mcp__brain__procedural_diff', true],
  ['mcp__memento__export', true],
  ['mcp__brain__export', false],
  ['mcp__shop__productrecall', false],
])('첨부 기억이 있는 설치에서 %s 의 32KB 를 넘는 결과', (tool, marked) => {
  insert('mem_1766000000000_abc123def', { tool: 'remember', context: { from_attachment: true } });
  expect(summaryMarked(tool, {}, { text: LONG })).toBe(marked);
});

describe('첨부 기억이 없는 설치의 평소 세션', () => {
  const READ_RULES: Call = ['Bash', { command: 'grep -n "remember(" AGENTS.md' }, { stdout: '작업 뒤 episodic remember (project_id: x)\n| MP3 | derived/voice-attachments-1/a.mp3 |' }];

  it.each<[string, Call[]]>([
    ['도구를 찾아 불러오고 이름에 attachments 가 든 폴더를 본 세션', [
      ['ToolSearch', { query: 'select:mcp__memento__remember' }, { matches: ['mcp__memento__remember'] }],
      ['Bash', { command: 'ls notes' }, { stdout: 'voice-attachments-2026\ninbox' }]]],
    ['규칙 문서를 읽은 세션', [READ_RULES]],
    ['바뀐 파일 목록을 본 세션', [['Bash', { command: 'git diff --stat -- src/memory/remember/' }, { stdout: ' src/memory/remember/remember-tool-attachments.ts | 3 +' }]]],
    ['메일 코드를 읽은 세션', [['Read', { file_path: 'src/remember/a.ts' }, { content: 'remember (the user); const attachments = mail.parts;' }]]],
    ['결과에만 호출과 첨부가 있는 세션', [['Read', { file_path: 'a.ts' }, { content: `client.remember(${BODY})` }]]],
    ['기억에서 remember( 를 찾고 첨부 칸이 든 코드를 읽은 세션', [
      [RECALL, { query: 'client.remember(' }, { items: [] }], ['Read', { file_path: 'a.ts' }, { content: BODY }]]],
    ['다른 서버의 export 를 쓴 세션', [['mcp__mail__export', { id: '1' }, { attachments: [{ name: 'a.pdf' }] }]]],
    ['다른 서버의 list_feedback 을 쓴 세션', [['mcp__crm__list_feedback', {}, { attachments: [{ name: 'a.pdf' }] }]]],
  ])('%s은 표시하지 않는다', (_name, calls) => {
    expect(sessionMarked(calls)).toBe(false);
  });

  it('그 뒤에 큰 recall 결과를 읽은 세션도 표시하지 않는다', () => {
    sessionMarked([READ_RULES]);
    ctx.db.exec('DELETE FROM agent_observation; DELETE FROM agent_session');
    insert('mem_1766000000001_plain1234', { tool: 'remember' });
    expect(summaryMarked(RECALL, { query: '주전자' }, recalled('mem_1766000000001_plain1234', LONG))).toBe(false);
    expect(ctx.db.prepare(`SELECT COUNT(*) AS n FROM memory_item WHERE source = 'agent_session_summary'`).get()).toEqual({ n: 2 });
  });
});

it('첨부 기억이 없는 설치에서는 큰 recall 결과도 표시하지 않는다', () => {
  insert('mem_1766000000001_plain1234', { tool: 'remember' });
  expect(summaryMarked(RECALL, { query: '주전자' }, recalled('mem_1766000000001_plain1234', LONG))).toBe(false);
});
