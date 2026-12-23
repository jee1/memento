/**
 * 부르지 않아도 붙는 기억에는 첨부 글이 없고, recall 로 직접 찾으면 그대로 나온다 (#1937 spec 9.6).
 * 길마다 실제 서버에 요청을 보내 응답 전체에서 표식을 찾는다. 함께 적은 본문과 보통 기억의 표식이 나오는지도 봐서,
 * 아무것도 붙지 않아 통과하는 일을 막는다.
 */
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getEmbeddingModelFilter } from '@memento/core/shared/config/embedding-models.js';
import { encodeFloat32Embedding } from '@memento/core/shared/utils/embedding-serialization.js';
import {
  buildAttachmentBlocks, renderDescribedLines, renderTranscribedLines, type ConvertedAttachment,
} from '@memento/core/domains/memory/attachment/attachment-body.js';
import { ToolContextKnowledgeContextAdapter } from '@memento/core/domains/personal-agent/adapters/tool-context-knowledge-context-adapter.js';
import { cleanupTestDatabase, setupTestDatabase, type TestDatabaseContext } from './test/helpers/test-database.js';

// 멈추는 파일 확인 (#1937). 걸리는 확인을 주입해 두었다가 상한을 재는 시험에만 켠다.
const probe = vi.hoisted(() => ({ hang: false, calls: 0 }));
vi.mock('@memento/core/domains/memory/attachment/attachment-path-guard.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@memento/core/domains/memory/attachment/attachment-path-guard.js')>();
  return {
    ...actual,
    probeInboxFile: async (relPath: string, expectedSize: number) => {
      probe.calls++;
      if (probe.hang) await new Promise(() => {});
      return actual.probeInboxFile(relPath, expectedSize);
    },
  };
});

const TOKEN = 'attachment-auto-text-token-0123456789';
const AGENT_TOKEN = 'attachment-auto-text-agent-0123456789';
const PROJECT_TOKEN = 'attachment-auto-text-project-0123456789';
const WRITE_TOKEN = 'attachment-auto-text-write-0123456789';
const HOST_PATH = '/host/inbox/a.jpg';
const MARKS = ['표식앞ZQA', '표식중ZQB', '표식뒤ZQC'] as const;
const OWN = '함께적은ZQD';
const PLAIN = '보통표식ZQP';
const QUERY = '파란 주전자';
const SHA = 'a'.repeat(64);
const FILLER = '파란 주전자가 탁자 위에 놓였다. '.repeat(12);
const TEXT = `${MARKS[0]} ${FILLER}${MARKS[1]} ${FILLER}${MARKS[2]}`;

const converted = (over: Partial<ConvertedAttachment>): ConvertedAttachment => ({
  kind: 'image', sha256: SHA, sizeBytes: 10, relPath: 'a.jpg', converter: 'none', text: '', ...over,
});
const blockOf = (over: Partial<ConvertedAttachment>) => buildAttachmentBlocks([converted(over)], 5000).body;
/** 서버가 나중에 채운 글. 덩어리의 sha256 줄 앞에 들어간다 */
const filled = (over: Partial<ConvertedAttachment>, lines: string) =>
  blockOf(over).replace(`원본 sha256: ${SHA}`, `${lines}\n원본 sha256: ${SHA}`);

const KINDS = {
  '글자 인식': { kind: 'image', word: '사진', block: () => blockOf({ converter: 'ocr:x', text: TEXT }) },
  '호출자 설명': { kind: 'image', word: '사진', block: () => blockOf({ description: TEXT }) },
  '그림 설명': { kind: 'image', word: '사진', block: () => filled({}, renderDescribedLines('fake#1', TEXT)) },
  받아쓰기: { kind: 'audio', word: '소리', block: () => filled({ kind: 'audio' }, renderTranscribedLines('fake', TEXT, 5000)) },
  'PDF 글': { kind: 'pdf', word: 'PDF', block: () => blockOf({ kind: 'pdf', converter: 'pdf-text:x', text: TEXT }) },
} as const;
type Kind = keyof typeof KINDS;
const KIND_NAMES = Object.keys(KINDS) as Kind[];
const originOf = (kind: Kind) => ({
  tool: 'remember', attachments: [{ kind: KINDS[kind].kind, sha256: SHA, path: 'a.jpg', size_bytes: 10 }],
});

let ctx: TestDatabaseContext | null = null;
let port = 0;
let closeServer: (() => Promise<void>) | null = null;

beforeEach(async () => {
  probe.hang = false;
  probe.calls = 0;
  bearer = TOKEN;
  vi.stubEnv('ADMIN_API_KEY', '');
  vi.stubEnv('MEMENTO_TOOLSET', 'full');
  vi.stubEnv('MEMENTO_OWNER_SCOPE_MODE', 'off');
  vi.stubEnv('MEMENTO_RELATED_MEMORIES_MAX', '3');
  vi.stubEnv('MEMENTO_REMEMBER_RELATED_MAX', '3');
  vi.stubEnv('MEMENTO_REMEMBER_DEDUP_LEXICAL_FLOOR', '0');
  vi.stubEnv('MEMENTO_API_TOKENS', JSON.stringify([
    { id: 't', secret: TOKEN, scopes: ['tools:invoke', 'admin:destructive'] },
    { id: 'a', secret: AGENT_TOKEN, scopes: ['tools:invoke'], agent_id: 'agent-me', project_id: 'proj-a' },
    { id: 'p', secret: PROJECT_TOKEN, scopes: ['tools:invoke'], project_id: 'proj-a' },
    { id: 'w', secret: WRITE_TOKEN, scopes: ['tools:write'] },
  ]));
  vi.stubEnv('MEMENTO_ATTACHMENT_INBOX_HOST_DIR', '/host/inbox');
  vi.resetModules();
  ctx = await setupTestDatabase();
  await ctx.services.batchScheduler?.stop();
  const { __test, cleanup } = await import('./http-server.js');
  __test.setTestDependencies({ database: ctx.db, serverServices: ctx.services });
  await __test.initializeServer();
  const server = __test.getServer() as http.Server;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  closeServer = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await cleanup();
  };
});

afterEach(async () => {
  await closeServer?.();
  closeServer = null;
  await cleanupTestDatabase(ctx);
  ctx = null;
  vi.unstubAllEnvs();
});

async function insert(id: string, content: string, opts: { origin?: unknown; type?: string; tags?: string[]; steps?: string } = {}): Promise<void> {
  const db = ctx!.db;
  db.prepare(
    `INSERT INTO memory_item (id, type, content, importance, privacy_scope, project_id, tags, steps, origin_source, created_at, is_deleted)
     VALUES (?, ?, ?, 0.8, 'team', 'proj-a', ?, ?, ?, CURRENT_TIMESTAMP, 0)`,
  ).run(id, opts.type ?? 'semantic', content, JSON.stringify(opts.tags ?? ['case']), opts.steps ?? null, JSON.stringify(opts.origin ?? { tool: 'remember' }));
  const unified = ctx!.services.embeddingService!.getUnifiedEmbeddingService();
  const vector = (await unified.generateEmbedding(QUERY))!.embedding;
  const provider = unified.getCurrentProviderName()!;
  db.prepare(
    `INSERT INTO memory_embedding
       (memory_id, embedding_provider, projection_type, embedding, dim, model, dimensions, precision, normalized, version, created_by)
     VALUES (?, ?, 'native', ?, ?, ?, ?, 32, 1, 1, 'test')`,
  ).run(id, provider, encodeFloat32Embedding(vector), vector.length, getEmbeddingModelFilter(provider), vector.length);
}

/** 첨부 기억, 그 글을 옮겨 담은 요약, 보통 기억 */
async function seed(kind: Kind): Promise<void> {
  await insert('mem_photo', `${OWN} 파란 주전자를 샀다\n\n${KINDS[kind].block()}`, { origin: originOf(kind), tags: ['case', 'project-brief'] });
  await insert('mem_summary', `파란 주전자 요약 ${TEXT}`, { origin: { tool: 'consolidation', context: { source_episodic_ids: ['mem_photo'] } } });
  await insert('mem_plain', `${PLAIN} 파란 주전자를 씻었다`);
}

/** 묶인 토큰으로 부를 때만 바꾼다 */
let bearer = TOKEN;
async function post(path: string, body: unknown, headers: Record<string, string> = {}): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${bearer}`, ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  expect(response.status, text).toBeLessThan(300);
  return text;
}
const rpc = (method: string, params: unknown, headers?: Record<string, string>) => post('/mcp', { jsonrpc: '2.0', id: 1, method, params }, headers);
const tool = (name: string, args: unknown, headers?: Record<string, string>) => rpc('tools/call', { name, arguments: args }, headers);
const HOOK = { 'X-Memento-Caller': 'hook' };
const OLD_HOOK_ARGS = { query: QUERY, type: 'semantic', tags: ['case'], limit: 15 };

/** memento-assistant 는 stdio 로도 붙는다. 표시가 없으면 이름으로 알아본다 */
async function stdioRecall(clientName: string, caller?: 'hook' | 'model', era: 'legacy' | 'modern' = 'legacy'): Promise<string> {
  const { stdioRequest } = await import('./test/helpers/stdio-exchange.js');
  return JSON.stringify(await stdioRequest(ctx!, era, 'tools/call', {
    name: 'recall', arguments: { query: QUERY, type: 'semantic' }, ...(caller ? { _meta: { 'memento/caller': caller } } : {}),
  }, clientName));
}

let sequence = 0;
/** 세션은 연 토큰의 것이라 토큰마다 따로 연다 */
const sessionId = () => `ses-${bearer}`;
const agentEvent = (type: 'SESSION_START' | 'PRE_COMPACT') => ({
  contract_version: 1, event_id: `evt-${++sequence}`, event_type: type, occurred_at: new Date().toISOString(),
  adapter_name: 'codex', adapter_version: '1.0.0', session_id: sessionId(), sequence_no: sequence, scope: { project_id: 'proj-a' },
  payload: type === 'SESSION_START' ? { client_version: '1.0.0', initial_context: QUERY } : { context_summary: QUERY, token_budget: 4096 },
});

/** 세 기억이 모두 붙는 자동 길 */
const AUTO_PATHS: Record<string, () => Promise<string>> = {
  memory_injection: () => tool('memory_injection', { query: QUERY, token_budget: 4000 }),
  'prompts/get': () => rpc('prompts/get', { name: 'memory_injection', arguments: { query: QUERY, token_budget: '4000' } }),
  '세션 시작': () => post('/api/v1/agent/sessions', agentEvent('SESSION_START')),
  '문맥 요약 직전': async () => {
    await post('/api/v1/agent/sessions', agentEvent('SESSION_START'));
    return post(`/api/v1/agent/sessions/${sessionId()}:pre-compact`, agentEvent('PRE_COMPACT'));
  },
  '훅 표시가 있는 recall': () => tool('recall', { query: QUERY, type: 'semantic' }, HOOK),
  '표시가 없는 옛 훅의 recall': () => tool('recall', OLD_HOOK_ARGS),
  '표시가 있는 REST recall': () => post('/tools/recall', { query: QUERY, memory_types: ['semantic'] }, HOOK),
  '표시가 있는 stdio recall': () => stdioRecall('some-bot', 'hook'),
  '표시가 있는 새 방식 stdio recall': () => stdioRecall('some-bot', 'hook', 'modern'),
  '표시가 없는 옛 memento-assistant': () => stdioRecall('memento-assistant'),
};

const expectNoAttachmentText = (body: string) => {
  for (const mark of MARKS) expect(body).not.toContain(mark);
};

describe.each(KIND_NAMES)('%s', (kind) => {
  beforeEach(() => seed(kind));

  it.each(Object.keys(AUTO_PATHS))('%s: 첨부 글은 빠지고 함께 적은 본문과 표시가 남는다', async (name) => {
    const body = await AUTO_PATHS[name]!();
    expectNoAttachmentText(body);
    expect(body).toContain(PLAIN);
    expect(body).toContain(`[${KINDS[kind].word} 있음, 거기서 읽은 글은 뺌] ${OWN}`);
    expect(body).toContain('[첨부에서 나온 글]');
    expect(body).toContain(HOST_PATH);
  }, 60_000);

  it('개인 비서 묶음: 서버가 모델에 보내는 글이라 첨부 기억이 통째로 빠진다', async () => {
    const { promptText, itemCount } = await new ToolContextKnowledgeContextAdapter(
      { db: ctx!.db, services: ctx!.services } as unknown as ConstructorParameters<typeof ToolContextKnowledgeContextAdapter>[0],
    ).buildContext({ userMessage: QUERY, tokenBudget: 4000, maxMemories: 5 });
    expectNoAttachmentText(promptText);
    expect(promptText).toContain(PLAIN);
    for (const gone of [OWN, '있음', '[첨부에서 나온 글]', 'a.jpg']) expect(promptText).not.toContain(gone);
    expect(itemCount).toBe(1);
  }, 60_000);

  it('직접 찾은 recall 은 첨부 글을 그대로 준다', async () => {
    for (const body of [
      await tool('recall', { query: QUERY, type: 'semantic' }),
      await tool('recall', { ...OLD_HOOK_ARGS, limit: 10 }),
      await tool('recall', OLD_HOOK_ARGS, { 'X-Memento-Caller': 'model' }),
      await post('/tools/recall', { query: QUERY, memory_types: ['semantic'] }),
      await stdioRecall('some-tool'),
      await stdioRecall('memento-assistant', 'model'),
    ]) for (const mark of [...MARKS, OWN, PLAIN]) expect(body).toContain(mark);
  }, 60_000);
});

describe('딸려 오는 본문', () => {
  beforeEach(() => seed('글자 인식'));

  it('예산이 작아 요약해도 새지 않는다', async () => {
    for (const budget of [60, 120, 250, 500]) expectNoAttachmentText(await tool('memory_injection', { query: QUERY, token_budget: budget }));
  }, 60_000);

  it('세션 시작은 표시뿐이라 본문이 같아진 첨부 기억 둘을 하나로 합치지 않는다', async () => {
    const only = (sha: string) => `[첨부 1: 그림, 원본은 받는 폴더에]\n글자 인식(ocr:x):\n파란 주전자 ${sha.slice(0, 4)}\n원본 sha256: ${sha}`;
    ctx!.db.prepare(`DELETE FROM memory_item`).run();
    for (const [id, sha] of [['mem_one', 'b'.repeat(64)], ['mem_two', 'c'.repeat(64)]] as const) {
      await insert(id, only(sha), { origin: { tool: 'remember', attachments: [{ kind: 'image', sha256: sha, path: `${id}.jpg`, size_bytes: 10 }] } });
    }
    const body = await AUTO_PATHS['세션 시작']!();
    expect(body.match(/\[사진 있음\] 거기서 읽은 글과/g)?.length).toBeGreaterThanOrEqual(2);
    for (const id of ['mem_one', 'mem_two']) expect(body).toContain(`/host/inbox/${id}.jpg`);
  }, 60_000);

  it('agent 에 묶인 토큰으로 부른 옛 훅의 recall 도 첨부 글을 뺀다', async () => {
    ctx!.db.prepare(`UPDATE memory_item SET owner_id = 'agent-me'`).run();
    bearer = AGENT_TOKEN;
    const body = await tool('recall', OLD_HOOK_ARGS);
    expectNoAttachmentText(body);
    expect(body).toContain(OWN);
  }, 60_000);

  it.each([
    ['덩어리 머리만 남고 sha256 줄을 잃은 본문', `옮겨 적음 ${TEXT}\n\n[첨부 1: 그림, 원본은 받는 폴더에]`],
    ['첫 덩어리 머리 앞에 서버가 쓴 설명 줄이 있는 본문', `그림 설명(모델이 씀, fake#1):\n${TEXT}\n\n${blockOf({})}`],
  ])('%s은 통째로 뺀다', async (_name, content) => {
    ctx!.db.prepare(`UPDATE memory_item SET content = ? WHERE id = 'mem_photo'`).run(content);
    const body = await tool('memory_injection', { query: QUERY, token_budget: 4000 });
    expectNoAttachmentText(body);
    expect(body).toContain('[사진 있음] 거기서 읽은 글과 맞아 붙은 기억');
  }, 60_000);

  it('프로젝트 브리프', async () => {
    const body = await tool('memory_injection', { query: '없는 낱말', project_id: 'proj-a', include_project_brief: true, token_budget: 4000 });
    expectNoAttachmentText(body);
    expect(body).toContain(OWN);
  }, 60_000);

  it('MCP 자원과 그 이웃', async () => {
    const photo = await rpc('resources/read', { uri: 'memory://mem_photo' });
    expectNoAttachmentText(photo);
    expect(photo).toContain(OWN);
    const plain = await rpc('resources/read', { uri: 'memory://mem_plain?include_neighbors=true' });
    expectNoAttachmentText(plain);
    expect(plain).toContain(PLAIN);
    expect(plain).toContain('mem_photo');
  }, 60_000);

  it('직접 찾은 recall 의 이웃과 연관 기억', async () => {
    ctx!.db.prepare(`UPDATE memory_item SET tags = '["alone"]' WHERE id = 'mem_plain'`).run();
    ctx!.db.prepare(`INSERT INTO memory_relation (source_id, target_id, relation_type, confidence) VALUES ('mem_plain', 'mem_photo', 'REFERENCES', 0.9)`).run();
    const args = { query: QUERY, type: 'semantic', tags: ['alone'] };
    const related = await tool('recall', args);
    expectNoAttachmentText(related);
    expect(related).toContain('related_memories');
    expect(related).toContain('mem_photo');
    const neighbors = await tool('recall', { ...args, include_neighbors: true });
    expectNoAttachmentText(neighbors);
    expect(neighbors).toContain('neighbors');
    expect(neighbors).toContain(OWN);
  }, 60_000);

  it('remember 응답의 연관 기억', async () => {
    const body = await tool('remember', { type: 'semantic', content: QUERY, project_id: 'proj-a' });
    expectNoAttachmentText(body);
    expect(body).toContain('mem_photo');
  }, 60_000);

  it('자동 recall 은 단계 칸에 옮겨 적은 첨부 글도 뺀다', async () => {
    await insert('mem_steps', '파란 주전자 닦는 절차', {
      type: 'procedural', origin: { tool: 'remember', context: { from_attachment: true } }, steps: JSON.stringify([TEXT]),
    });
    const args = { query: QUERY, type: 'procedural' };
    expect(await tool('recall', args)).toContain(MARKS[0]);
    for (const extra of [{}, { return_format: 'steps_only' }]) {
      const body = await tool('recall', { ...args, ...extra }, HOOK);
      expectNoAttachmentText(body);
      expect(body).toContain('mem_steps');
    }
  }, 60_000);

  it('get_memory_neighbors 의 이웃', async () => {
    const body = await tool('get_memory_neighbors', { memory_id: 'mem_plain', similarity_threshold: 0 });
    expectNoAttachmentText(body);
    expect(body).toContain('mem_photo');
    expect(body).toContain(OWN);
  }, 60_000);

  it.each([
    ['덩어리를 지우고 고친 뒤 작업이 새 덩어리를 붙인 기억', `파란 주전자 ${TEXT}`, `\n\n${blockOf({})}`],
    ['덩어리를 남기고 그 위에 옮겨 적은 기억', `파란 주전자 ${TEXT}\n\n${blockOf({})}`, ''],
  ])('%s은 본문을 통째로 뺀다', async (_name, edited, appended) => {
    await tool('remember', { type: 'semantic', memory_id: 'mem_photo', update_mode: 'replace', content: edited });
    const db = ctx!.db;
    db.prepare(`UPDATE memory_item SET content = content || ? WHERE id = 'mem_photo'`).run(appended);
    const { content } = db.prepare(`SELECT content FROM memory_item WHERE id = 'mem_photo'`).get() as { content: string };
    expect(content).toContain(MARKS[0]);
    expect(content).toContain(`원본 sha256: ${SHA}`);
    const { attachmentFreeContents } = await import('@memento/core/domains/memory/attachment/attachment-auto-text.js');
    const shown = attachmentFreeContents(db, [{ id: 'mem_photo', content }]).get('mem_photo');
    expect(shown).toMatch(/^\[사진 있음\] 거기서 읽은 글과 맞아 붙은 기억/);
    expectNoAttachmentText(await tool('memory_injection', { query: QUERY, token_budget: 4000 }));
  }, 60_000);

  it('덩어리를 잃게 고쳐 쓴 첨부 기억은 본문을 통째로 뺀다', async () => {
    ctx!.db.prepare(`UPDATE memory_item SET content = ? WHERE id = 'mem_photo'`).run(`파란 주전자 ${TEXT}`);
    const body = await tool('memory_injection', { query: QUERY, token_budget: 4000 });
    expectNoAttachmentText(body);
    expect(body).toContain('[사진 있음] 거기서 읽은 글과 맞아 붙은 기억');
  }, 60_000);
});

/** 위치는 읽을 수 있고 소유한 기억에만 붙는다. 권한이 없으면 표시만 남는다 */
describe('첨부 위치', () => {
  beforeEach(async () => {
    await seed('글자 인식');
    // 연관 기억과 이웃으로 mem_photo 가 딸려 오게 한다
    ctx!.db.prepare(`UPDATE memory_item SET tags = '["alone"]' WHERE id = 'mem_plain'`).run();
    ctx!.db.prepare(`INSERT INTO memory_relation (source_id, target_id, relation_type, confidence) VALUES ('mem_plain', 'mem_photo', 'REFERENCES', 0.9)`).run();
  });

  const own = (owner: string) => ctx!.db.prepare('UPDATE memory_item SET owner_id = ?').run(owner);
  const alone = { query: QUERY, type: 'semantic', tags: ['alone'] };
  const LOCATED_PATHS: Record<string, () => Promise<string>> = {
    memory_injection: AUTO_PATHS.memory_injection!,
    'prompts/get': AUTO_PATHS['prompts/get']!,
    '세션 시작': AUTO_PATHS['세션 시작']!,
    '문맥 요약 직전': AUTO_PATHS['문맥 요약 직전']!,
    '훅 표시가 있는 recall': AUTO_PATHS['훅 표시가 있는 recall']!,
    '프로젝트 브리프': () => tool('memory_injection', { query: '없는 낱말', project_id: 'proj-a', include_project_brief: true, token_budget: 4000 }),
    'recall 의 연관 기억': () => tool('recall', alone),
    'recall 의 이웃': () => tool('recall', { ...alone, include_neighbors: true }),
    get_memory_neighbors: () => tool('get_memory_neighbors', { memory_id: 'mem_plain', similarity_threshold: 0 }),
    'resources/read 본문': () => rpc('resources/read', { uri: 'memory://mem_photo' }),
    'resources/read 이웃': () => rpc('resources/read', { uri: 'memory://mem_plain?include_neighbors=true' }),
    'remember 의 연관 기억': () => tool('remember', { type: 'semantic', content: QUERY, project_id: 'proj-a' }),
  };

  it.each(Object.keys(LOCATED_PATHS))('%s: 묶이지 않은 토큰과 소유한 agent 는 위치를 받는다', async (name) => {
    expect(await LOCATED_PATHS[name]!()).toContain(HOST_PATH);
    ctx!.db.prepare(`DELETE FROM memory_item WHERE id NOT LIKE 'mem\\_p%' ESCAPE '\\' AND id <> 'mem_summary'`).run();
    own('agent-me');
    bearer = AGENT_TOKEN;
    expect(await LOCATED_PATHS[name]!()).toContain(HOST_PATH);
  }, 60_000);

  it.each(Object.keys(LOCATED_PATHS))('%s: project 에만 묶인 토큰은 표시만 받고, 남의 기억을 볼 수 없는 agent 는 아무것도 받지 못한다', async (name) => {
    own('agent-other');
    bearer = PROJECT_TOKEN;
    const shared = await LOCATED_PATHS[name]!();
    expect(shared).not.toContain('a.jpg');
    // remember 는 project 에만 묶인 토큰에 남의 기억을 연관 기억으로 붙이지 않는다
    if (name !== 'remember 의 연관 기억') expect(shared).toContain('사진 있음');
    bearer = AGENT_TOKEN;
    const hidden = await LOCATED_PATHS[name]!();
    expect(hidden).not.toContain('a.jpg');
    expect(hidden).not.toContain('사진 있음');
  }, 60_000);

  it('쓰기만 되는 토큰은 remember 의 연관 기억에서 본문도 위치도 받지 못한다', async () => {
    bearer = WRITE_TOKEN;
    const body = await LOCATED_PATHS['remember 의 연관 기억']!();
    expect(body).toContain('memory_id');
    expect(body).not.toContain('a.jpg');
    expect(body).not.toContain('사진 있음');
  }, 60_000);

  it.each(Object.keys(LOCATED_PATHS))('%s: 받는 폴더 조회가 끝나지 않아도 상한 안에 위치 없이 본문을 돌려준다', async (name) => {
    // 파일 확인은 기능이 켜졌을 때만 돈다
    (await import('@memento/core/shared/config/index.js')).mementoConfig.attachmentsEnabled = true;
    probe.hang = true;
    const started = Date.now();
    const body = await LOCATED_PATHS[name]!();
    expect(Date.now() - started).toBeLessThan(3000);
    expect(body).not.toContain(HOST_PATH);
    expect(probe.calls).toBe(1);
    if (name === 'remember 의 연관 기억') {
      expect(body).toContain('memory_id');
      expect(body).toContain('기억이 저장되었습니다');
    } else {
      expect(body).toContain('파란 주전자');
    }
  }, 60_000);
});
