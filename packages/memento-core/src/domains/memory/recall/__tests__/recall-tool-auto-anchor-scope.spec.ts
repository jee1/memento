import { expect, it, vi } from 'vitest';
import { describeRecallTool, db, tool, context, hybridSearchEngine } from './recall-tool.test-setup.js';

describeRecallTool('automatic anchors and token scope', () => {
  it.each([
    ['an unbound caller', {}, 1],
    ['a token bound only to a project', { boundProjectId: 'proj-1' }, 0],
  ])('%s recalls the memory and leaves %i slot rows', async (_label, binding, slots) => {
    db.prepare(`INSERT INTO memory_item (id, type, content, project_id) VALUES ('m-p1', 'semantic', 'in proj-1', 'proj-1')`).run();
    vi.spyOn(hybridSearchEngine, 'search').mockResolvedValue({
      items: [{ id: 'm-p1', type: 'semantic', content: 'in proj-1', score: 1 }], total_count: 1, query_time: 0,
    } as Awaited<ReturnType<typeof hybridSearchEngine.search>>);

    const result = JSON.parse((await tool.handle({ query: 'proj-1', type: 'semantic', auto_set_anchor: true }, { ...context, ...binding })).content[0]!.text!);

    expect(result.items.map((item: { id: string }) => item.id)).toEqual(['m-p1']);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM anchor`).get()).toEqual({ n: slots });
  });
});
