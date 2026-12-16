import { expect, it, vi } from "vitest";
import { describeRecallTool, tool, context, hybridSearchEngine } from "./recall-tool.test-setup.js";

describeRecallTool("internal search filters", () => {
  it('does not turn the internal owner_absent and project_absent filters on from tool input', async () => {
    const search = vi.spyOn(hybridSearchEngine, 'search').mockResolvedValue({ items: [], total_count: 0, query_time: 1 });
    const params = { query: '결정', type: 'semantic', owner_absent: true, project_absent: true, filters: { owner_absent: true, project_absent: true } };
    await tool.handle(params as unknown as Parameters<typeof tool.handle>[0], context);
    expect(search).toHaveBeenCalled();
    for (const [, request] of search.mock.calls) {
      expect(request.filters).not.toHaveProperty('owner_absent');
      expect(request.filters).not.toHaveProperty('project_absent');
    }
  });
});
