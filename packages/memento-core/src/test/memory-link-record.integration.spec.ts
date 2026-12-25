/**
 * MEMENTO_MEMORY_LINK=record 설치에서 remember 의 물음과 link_memory 의 답이 이어지는지 확인한다.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MementoCoreInstance } from '../index.js';
import {
  TOOL_ACCESS,
  closeDatabase,
  createMementoCore,
  createToolContext,
  executeTool,
  getExposedTools,
} from '../index.js';
import { LOCAL_EMBEDDING_MODEL } from '../shared/config/embedding-models.js';
import type { ToolContext } from '../tools/types.js';

// 도구 등록이 import 때 설정을 읽는다
vi.hoisted(() => {
  process.env.MEMENTO_MEMORY_LINK = 'record';
});

let core: MementoCoreInstance;

/** 답의 칸은 여기 한 곳에만 적는다 */
const ANSWER = { earlier_target: '표식앞대상QZA', target: '표식새대상QZB', link: true };

const FIRST = {
  type: 'episodic',
  content: '#1234 창고 이전 첫째 기록. 짐을 절반 옮겼다.',
  project_id: 'proj-a',
  tags: ['issue-1234'],
};
const SECOND = { ...FIRST, content: '#1234 창고 이전 둘째 기록. 남은 짐을 모두 옮겨 끝냈다.' };

interface RememberResponse {
  memory_id: string;
  updated?: boolean;
  reconfirmed?: unknown;
  link_question?: { memory_id: string; earlier_id: string; question: string };
}

// '둘째' 글은 첫째와 코사인 0.8 로 겹친다
function mockEmbeddingResult(text: string) {
  const embedding = new Array(LOCAL_EMBEDDING_MODEL.dimensions).fill(0);
  if (text.includes('둘째')) {
    embedding[0] = 0.8;
    embedding[1] = 0.6;
  } else {
    embedding[0] = 1;
  }
  return { embedding, model: LOCAL_EMBEDDING_MODEL.storedName, usage: { prompt_tokens: 1, total_tokens: 1 } };
}

async function call<T>(name: string, params: Record<string, unknown>, overrides: Partial<ToolContext> = {}): Promise<T> {
  const context = { ...createToolContext(core.db, core.services), ...overrides };
  const result = await executeTool(name, params, context);
  return JSON.parse((result.content[0] as { text: string }).text) as T;
}

async function waitForEmbedding(memoryId: string): Promise<void> {
  await vi.waitFor(
    () => {
      const row = core.db.prepare('SELECT 1 AS ok FROM memory_embedding WHERE memory_id = ?').get(memoryId);
      if (!row) throw new Error(`임베딩이 아직 없다: ${memoryId}`);
    },
    { timeout: 5000, interval: 50 },
  );
}

async function remember(params: Record<string, unknown>, overrides: Partial<ToolContext> = {}): Promise<RememberResponse> {
  const response = await call<RememberResponse>('remember', params, overrides);
  expect(response.memory_id).toMatch(/^mem_/);
  await waitForEmbedding(response.memory_id);
  return response;
}

/** 앞 시험의 telemetry 는 비운 뒤에 늦게 써질 수 있어 이 시험의 새 기억 것만 읽는다 */
function linkEvents(memoryId: string): Array<{ event_type: string; extra_data: string }> {
  return core.db
    .prepare(
      `SELECT event_type, extra_data FROM telemetry_events
       WHERE event_type LIKE 'memory.link.%' AND json_extract(extra_data, '$.memory_id') = ? ORDER BY event_type`,
    )
    .all(memoryId) as Array<{ event_type: string; extra_data: string }>;
}

describe('앞 기록에 이을지 묻는 기능을 켠 설치', () => {
  beforeAll(async () => {
    core = await createMementoCore({ dbPath: ':memory:' });
    await core.services.batchScheduler?.stop();

    const unified = core.services.embeddingService!.getUnifiedEmbeddingService();
    vi.spyOn(unified, 'generateEmbedding').mockImplementation(async (text: string) => mockEmbeddingResult(text));
    vi.spyOn(unified, 'embedQuery').mockImplementation(async (text: string) => mockEmbeddingResult(text));
    vi.spyOn(unified, 'getCurrentProviderName').mockReturnValue('minilm');
    vi.spyOn(core.services.embeddingService!, 'isAvailable').mockReturnValue(true);
  });

  afterAll(() => {
    vi.restoreAllMocks();
    closeDatabase(core.db);
    delete process.env.MEMENTO_MEMORY_LINK;
  });

  beforeEach(() => {
    core.db.exec('DELETE FROM memory_embedding');
    core.db.exec('DELETE FROM memory_item');
  });

  it('앞 기억이 있으면 물음이 붙고 나머지 응답의 키는 끈 설치와 같다', async () => {
    const first = await remember(FIRST);
    const second = await remember(SECOND);

    expect(first).not.toHaveProperty('link_question');
    expect(second.link_question).toMatchObject({ memory_id: second.memory_id, earlier_id: first.memory_id });
    expect(second.link_question!.question).toContain(FIRST.content);
    // 끈 설치의 스냅샷(memory-link-off)의 키 순서
    expect(Object.keys(second)).toEqual([
      'memory_id',
      'type',
      'message',
      'embedding_pending',
      'similarity_warning',
      'related_memories',
      'link_question',
    ]);
  });

  it('답하면 성공하고 물음과 답이 본문 없이 한 행씩 남는다', async () => {
    const first = await remember(FIRST);
    const second = await remember(SECOND);

    const answered = await call<{ success: boolean }>('link_memory', {
      memory_id: second.memory_id,
      earlier_id: first.memory_id,
      ...ANSWER,
    });

    expect(answered.success).toBe(true);
    await vi.waitFor(() => {
      expect(linkEvents(second.memory_id).map((row) => row.event_type)).toEqual(['memory.link.asked', 'memory.link.judged']);
    });
    for (const { extra_data } of linkEvents(second.memory_id)) {
      for (const hidden of ['창고 이전', ANSWER.earlier_target, ANSWER.target]) {
        expect(extra_data).not.toContain(hidden);
      }
    }
  });

  it('임베딩이 저장되기 전에 물음에 바로 답해도 받는다', async () => {
    const first = await remember(FIRST);
    const second = await call<RememberResponse>('remember', SECOND);
    core.db.prepare('DELETE FROM memory_embedding WHERE memory_id = ?').run(second.memory_id);
    expect(second.link_question?.earlier_id).toBe(first.memory_id);

    const answered = await call<{ success: boolean }>('link_memory', {
      memory_id: second.memory_id, earlier_id: first.memory_id, ...ANSWER,
    });
    expect(answered.success).toBe(true);
  });

  it.each([
    ['type 이 semantic', { ...SECOND, type: 'semantic' }, {}],
    ['본문과 태그에 번호가 없음', { ...SECOND, content: '창고 이전 둘째 기록. 남은 짐을 모두 옮겼다.', tags: [] }, {}],
    ['읽기 권한이 없음', SECOND, { canReadMemories: false }],
  ])('%s 이면 묻지 않는다', async (_label, params, overrides) => {
    await remember(FIRST);
    const response = await remember(params, overrides);
    expect(response).not.toHaveProperty('link_question');
  });

  it('같은 본문을 다시 저장해 재확인되면 묻지 않는다', async () => {
    await remember(FIRST);
    await remember(SECOND);
    const again = await remember(SECOND);
    expect(again.reconfirmed).toBeDefined();
    expect(again).not.toHaveProperty('link_question');
  });

  it('memory_id 로 갱신하면 묻지 않는다', async () => {
    await remember(FIRST);
    const second = await remember(SECOND);
    const updated = await remember({
      ...SECOND,
      content: '#1234 창고 이전 둘째 기록. 마지막 짐까지 확인했다.',
      memory_id: second.memory_id,
      update_mode: 'replace',
    });
    expect(updated.updated).toBe(true);
    expect(updated).not.toHaveProperty('link_question');
  });

  it('물음을 만들다 오류가 나도 저장은 성공하고 물음만 빠진다', async () => {
    await remember(FIRST);
    const prepare = core.db.prepare.bind(core.db);
    let thrown = 0;
    const spy = vi.spyOn(core.db, 'prepare').mockImplementation((sql: string) => {
      if (sql.includes('AS row_no')) {
        thrown += 1;
        throw new Error('고장');
      }
      return prepare(sql);
    });
    try {
      const response = await remember(SECOND);
      expect(thrown).toBeGreaterThan(0);
      expect(response).not.toHaveProperty('link_question');
      expect(core.db.prepare('SELECT 1 AS ok FROM memory_item WHERE id = ?').get(response.memory_id)).toBeDefined();
    } finally {
      spy.mockRestore();
    }
  });

  it('core 목록에 link_memory 가 있고 읽기와 쓰기로 선언된다', () => {
    expect(getExposedTools('core').map((tool) => tool.name)).toContain('link_memory');
    expect(TOOL_ACCESS.link_memory).toMatchObject({ reads: true, writes: true });
  });

  it('link_memory 정의는 500자 이하라 7,500자까지인 나머지 정의와 더해도 8,000자를 넘지 않는다', () => {
    const chars = (tools: ReturnType<typeof getExposedTools>) => tools.reduce((sum, tool) => sum + JSON.stringify({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }).length, 0);
    const tools = getExposedTools('core');
    // 첨부와 음성을 켠 설치의 나머지 정의는 다른 시험이 7,500자로 막는다
    expect(chars(tools.filter((tool) => tool.name === 'link_memory'))).toBeLessThanOrEqual(500);
    expect(chars(tools)).toBeLessThanOrEqual(8000);
  });
});
