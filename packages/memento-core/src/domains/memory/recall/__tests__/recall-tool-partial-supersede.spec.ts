import { createHash } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';
import { describeRecallTool, db, tool, context, hybridSearchEngine } from './recall-tool.test-setup.js';

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const OLD_TEXT = '회의실은 3층에 있다. 프로젝터는 2대다.';
const NEW_TEXT = '회의실을 4층으로 옮겼다.';

describeRecallTool('부분 대체 표시 (#1943)', () => {
  beforeEach(() => {
    for (const [id, content] of [['old', OLD_TEXT], ['new', NEW_TEXT]]) {
      db.prepare("INSERT INTO memory_item (id, type, content, importance, created_at) VALUES (?, 'semantic', ?, 0.5, ?)")
        .run(id, content, '2026-11-01T00:00:00.000Z');
    }
    db.prepare(
      `INSERT INTO memory_supersede_candidate (
         id, old_memory_id, new_memory_id, owner_id, project_id, privacy_scope, memory_type, verdict, rationale,
         evidence_quote, old_evidence_quote, old_content_sha256, new_content_sha256, provider, model, prompt_version,
         input_hash, llm_logical_request_id, created_at
       ) VALUES ('c1', 'old', 'new', NULL, NULL, 'private', 'semantic', 'partial', '층만 바뀜',
                 '회의실을 4층으로 옮겼다', '회의실은 3층에 있다', ?, ?, 'anthropic', 'm', 'v3', 'h1', NULL, ?)`,
    ).run(sha256(OLD_TEXT), sha256(NEW_TEXT), new Date().toISOString());
    vi.spyOn(hybridSearchEngine, 'search').mockResolvedValue({
      items: ['old', 'new'].map((id, index) => ({
        id,
        content: id === 'old' ? OLD_TEXT : NEW_TEXT,
        type: 'semantic',
        importance: 0.5,
        created_at: new Date().toISOString(),
        finalScore: 0.9 - index * 0.1,
      })),
      total_count: 2,
      query_time: 1,
    } as never);
  });

  it('옛 항목에 일부 값을 바꾼 새 기억 id 를 붙이고 옛 항목은 결과에 남긴다', async () => {
    const result = await tool.handle({ query: '회의실', type: 'semantic', limit: 10 }, context);
    const data = JSON.parse(result.content[0].text);

    const byId = new Map(data.items.map((item: { memory_id: string }) => [item.memory_id, item]));
    expect(byId.get('old')).toMatchObject({
      partially_superseded_by: [{ memory_id: 'new', note: '일부 값이 new 로 바뀜' }],
    });
    expect(byId.get('new')).not.toHaveProperty('partially_superseded_by');
  });
});
