import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mementoConfig } from '../../../../shared/config/index.js';
import { RESPONSE_RELATED_NOTE } from '../../related/related-memories.js';
import { describeRecallTool, db, tool, context, hybridSearchEngine } from './recall-tool.test-setup.js';

function insert(id: string, content: string): void {
  db.prepare("INSERT INTO memory_item (id, type, content, importance, created_at) VALUES (?, 'episodic', ?, 0.5, ?)")
    .run(id, content, `2026-11-0${id.length}T00:00:00.000Z`);
}

function stubSearch(ids: string[]): void {
  vi.spyOn(hybridSearchEngine, 'search').mockResolvedValue({
    items: ids.map((id, index) => ({
      id,
      content: `결과 ${id}`,
      type: 'episodic',
      importance: 0.5,
      created_at: new Date().toISOString(),
      finalScore: 0.9 - index * 0.1,
    })),
    total_count: ids.length,
    query_time: 1,
  } as never);
}

describeRecallTool('연관 기억 (#1932)', () => {
  let savedMax: number;

  beforeEach(() => {
    savedMax = mementoConfig.relatedMemoriesMax;
    insert('seed', '이슈 #1932 연관 기억');
    insert('same-issue', '#1932 구현 메모');
    insert('linked', '이어진 기억');
    db.prepare("INSERT INTO memory_relation (source_id, target_id, relation_type, confidence) VALUES ('seed', 'linked', 'FOLLOWS', 0.8)").run();
    stubSearch(['seed']);
  });

  afterEach(() => {
    mementoConfig.relatedMemoriesMax = savedMax;
  });

  async function recall(ctx = context) {
    const result = await tool.handle({ query: '연관', type: 'episodic', limit: 10 }, ctx);
    return JSON.parse(result.content[0].text);
  }

  it('설정 3 이면 이슈, 관계 순으로 최상위 related_memories 에 붙는다', async () => {
    mementoConfig.relatedMemoriesMax = 3;

    const data = await recall();

    expect(data.related_memories.note).toBe(RESPONSE_RELATED_NOTE);
    expect(data.related_memories.items.map((item: { memory_id: string; why: string }) => [item.memory_id, item.why])).toEqual([
      ['same-issue', 'same issue #1932'],
      ['linked', 'FOLLOWS'],
    ]);
    expect(data.related_memories.items[0]).toEqual({
      memory_id: 'same-issue',
      type: 'episodic',
      summary: '#1932 구현 메모',
      why: 'same issue #1932',
    });
    expect(data.items.map((item: { memory_id: string }) => item.memory_id)).toEqual(['seed']);
  });

  it('설정 0 이면 키가 없고 관계와 이슈 조회도 하지 않는다', async () => {
    mementoConfig.relatedMemoriesMax = 0;
    const prepare = vi.spyOn(db, 'prepare');

    const data = await recall();

    expect(data).not.toHaveProperty('related_memories');
    const sqls = prepare.mock.calls.map(([sql]) => String(sql));
    expect(sqls.some((sql) => sql.includes('FROM memory_relation'))).toBe(false);
    expect(sqls.some((sql) => sql.includes('memory_item_fts MATCH'))).toBe(false);
  });

  it('읽기 권한이 없는 호출자에게는 붙이지 않는다', async () => {
    mementoConfig.relatedMemoriesMax = 3;

    const data = await recall({ ...context, canReadMemories: false });

    expect(data).not.toHaveProperty('related_memories');
  });

  it('토큰에 묶인 호출자는 자기 스코프 밖 기억을 연관으로 받지 않는다', async () => {
    mementoConfig.relatedMemoriesMax = 3;
    db.prepare("UPDATE memory_item SET owner_id = 'other' WHERE id = 'same-issue'").run();
    db.prepare("UPDATE memory_item SET owner_id = 'me' WHERE id IN ('seed', 'linked')").run();

    const data = await recall({ ...context, boundAgentId: 'me' });

    expect(data.related_memories.items.map((item: { memory_id: string }) => item.memory_id)).toEqual(['linked']);
  });
});
