/**
 * MEMENTO_MEMORY_LINK 를 켜지 않은 설치의 remember, recall, memory_injection 응답을 고정한다.
 * 같은 번호의 앞 기억이 있어도 저장 응답에 물음이 붙지 않고 나머지 글자도 그대로여야 한다.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { MementoCoreInstance } from '../index.js';
import { createMementoCore, createToolContext, executeTool, closeDatabase } from '../index.js';
import { LOCAL_EMBEDDING_MODEL } from '../shared/config/embedding-models.js';

let core: MementoCoreInstance;

// 기억 id 는 실행마다 달라진다. 순서대로 <기억1>, <기억2> 로 바꿔 스냅샷을 안정적으로 만든다.
const memoryNames = new Map<string, string>();
let memoryNameCount = 0;

function stable(text: string): string {
  let out = text.replace(/mem_\d+_[a-z0-9]+/g, (id) => {
    let name = memoryNames.get(id);
    if (!name) {
      memoryNameCount += 1;
      name = `<기억${memoryNameCount}>`;
      memoryNames.set(id, name);
    }
    return name;
  });
  out = out.replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?Z?/g, '<시각>');
  // 실행마다 달라지는 수치 필드를 걷는다
  out = out.replace(/("query_time":\s*)-?\d+(\.\d+)?/g, '$1<수>');
  out = out.replace(/("token_estimate":\s*)-?\d+(\.\d+)?/g, '$1<수>');
  out = out.replace(/("(?:final_score|text_score|vector_score)":\s*)-?\d+(\.\d+)?/g, '$1<수>');
  out = out.replace(/("avg_confidence":\s*)-?\d+(\.\d+)?/g, '$1<수>');
  // 자료 경계의 무작위 표식과 분 단위 저장 시각
  out = out.replace(/memento-material-[0-9a-f]+/g, 'memento-material-<표식>');
  out = out.replace(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}Z/g, '<시각>');
  return out;
}

async function call(name: string, params: Record<string, unknown>): Promise<string> {
  const result = await executeTool(name, params, createToolContext(core.db, core.services));
  const content = result.content[0] as { type: string; text: string };
  return content.text;
}

async function waitForEmbedding(memoryId: string): Promise<void> {
  await vi.waitFor(
    () => {
      const row = core.db
        .prepare('SELECT 1 AS ok FROM memory_embedding WHERE memory_id = ?')
        .get(memoryId) as { ok: number } | undefined;
      if (!row) throw new Error(`임베딩이 아직 없다: ${memoryId}`);
    },
    { timeout: 5000, interval: 50 }
  );
}

// 텍스트에 따라 고정 벡터를 준다. '둘째' 기억은 첫째와 코사인 0.8 로 겹친다.
function fixedEmbedding(text: string): number[] {
  const embedding = new Array(LOCAL_EMBEDDING_MODEL.dimensions).fill(0);
  if (text.includes('둘째')) {
    embedding[0] = 0.8;
    embedding[1] = 0.6;
  } else {
    embedding[0] = 1;
  }
  return embedding;
}

function mockEmbeddingResult(text: string) {
  return {
    embedding: fixedEmbedding(text),
    model: LOCAL_EMBEDDING_MODEL.storedName,
    usage: { prompt_tokens: 1, total_tokens: 1 },
  };
}

describe('앞 기록에 이을지 묻는 기능이 꺼진 설치', () => {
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
  });

  it('번호가 겹치는 기억이 있어도 저장과 읽기 응답이 지금과 같다', async () => {
    const first = await call('remember', {
      type: 'episodic',
      content: '#1234 창고 이전 첫째 기록. 짐을 절반 옮겼다.',
      project_id: 'proj-a',
      tags: ['issue-1234'],
    });
    stable(first);
    const firstId = (JSON.parse(first) as { memory_id: string }).memory_id;
    await waitForEmbedding(firstId);

    const second = await call('remember', {
      type: 'episodic',
      content: '#1234 창고 이전 둘째 기록. 남은 짐을 모두 옮겨 끝냈다.',
      project_id: 'proj-a',
      tags: ['issue-1234'],
    });
    const secondId = (JSON.parse(second) as { memory_id: string }).memory_id;
    await waitForEmbedding(secondId);

    expect(stable(second)).toMatchSnapshot('remember');
    const parsed = JSON.parse(second) as Record<string, unknown>;
    expect(parsed).not.toHaveProperty('link_question');

    const recallText = await call('recall', {
      query: '#1234 창고 이전',
      type: 'episodic',
      limit: 5,
    });
    expect(stable(recallText)).toMatchSnapshot('recall');

    const injectionText = await call('memory_injection', {
      query: '#1234 창고 이전',
      project_id: 'proj-a',
    });
    expect(stable(injectionText)).toMatchSnapshot('memory_injection');
  });
});
