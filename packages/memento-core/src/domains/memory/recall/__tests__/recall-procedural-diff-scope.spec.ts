import { it, expect, vi } from 'vitest';
import { describeRecallTool, db, tool, context, hybridSearchEngine } from './recall-tool.test-setup.js';

function insertProcedure(id: string, owner: string, version: number, deleted = false, project: string | null = null): void {
  db.prepare(`
    INSERT INTO memory_item (
      id, type, content, owner_id, project_id, task_goal, steps, version, version_series_id, is_deleted
    ) VALUES (?, 'procedural', 'scope procedure', ?, ?, ?, ?, ?, 'scope-series', ?)
  `).run(id, owner, project, `${id} goal`, JSON.stringify([`${id} step`]), version, Number(deleted));
}

async function recall(includeDiffWith: string, boundAgentId?: string, includeVersionChain = false, boundProjectId?: string) {
  vi.spyOn(hybridSearchEngine, 'search').mockResolvedValue({
    items: [{
      id: 'current', content: 'scope procedure', type: 'procedural', owner_id: 'owner-a',
      importance: 0.8, created_at: new Date().toISOString(), finalScore: 0.95,
    }],
    total_count: 1,
    query_time: 5,
  });
  const result = await tool.handle({
    query: 'scope procedure', type: 'procedural', include_metadata: true,
    include_diff_with: includeDiffWith, include_version_chain: includeVersionChain,
  }, { ...context, boundAgentId, boundProjectId });
  const data = JSON.parse(result.content[0].text);
  expect(data.items).toHaveLength(1);
  return data.items[0];
}

describeRecallTool('procedural enrichment caller scope', () => {
  it('does not compare another owner’s procedure', async () => {
    insertProcedure('current', 'owner-a', 4);
    insertProcedure('foreign', 'owner-b', 3);

    const item = await recall('foreign', 'owner-a');

    expect(item.diff_with).toBeNull();
    expect(JSON.stringify(item)).not.toContain('foreign goal');
    expect(JSON.stringify(item)).not.toContain('foreign step');
  });

  it.each(['owner-a', undefined])('preserves authorized comparisons for caller %s', async (boundAgentId) => {
    insertProcedure('current', 'owner-a', 4);
    insertProcedure('target', boundAgentId ? 'owner-a' : 'owner-b', 3);

    const item = await recall('target', boundAgentId);

    expect(item.diff_with.task_goal.right).toBe('target goal');
    expect(item.diff_with.steps[0].right).toBe('target step');
  });

  it.each(['owner-a', undefined])('excludes deleted comparison targets for caller %s', async (boundAgentId) => {
    insertProcedure('current', 'owner-a', 4);
    insertProcedure('deleted', 'owner-a', 3, true);

    const item = await recall('deleted', boundAgentId);

    expect(item.diff_with).toBeNull();
  });

  it('scopes previous comparisons and version chains to active owned procedures', async () => {
    insertProcedure('current', 'owner-a', 4);
    insertProcedure('foreign', 'owner-b', 3);
    insertProcedure('deleted', 'owner-a', 2, true);
    insertProcedure('previous', 'owner-a', 1);

    const item = await recall('previous', 'owner-a', true);

    expect(item.version_chain.map((entry: { id: string }) => entry.id)).toEqual(['previous', 'current']);
    expect(item.diff_with_previous.left_id).toBe('previous');
    expect(item.diff_with_previous.task_goal.left).toBe('previous goal');
  });

  it('preserves the active cross-owner version chain for an unbound caller', async () => {
    insertProcedure('current', 'owner-a', 4);
    insertProcedure('foreign', 'owner-b', 3);
    insertProcedure('deleted', 'owner-a', 2, true);

    const item = await recall('previous', undefined, true);

    expect(item.version_chain.map((entry: { id: string }) => entry.id)).toEqual(['foreign', 'current']);
    expect(item.diff_with_previous.left_id).toBe('foreign');
  });

  it('returns no previous diff when only another owner’s older procedure remains', async () => {
    insertProcedure('current', 'owner-a', 4);
    insertProcedure('foreign', 'owner-b', 3);

    const item = await recall('previous', 'owner-a');

    expect(item.diff_with_previous).toBeNull();
  });

  it.each([['owner-a', 'proj-1'], [undefined, 'proj-1']])('compares only procedures inside the bound project (owner %s)', async (boundAgentId, boundProjectId) => {
    insertProcedure('current', 'owner-a', 4, false, 'proj-1');
    insertProcedure('elsewhere', 'owner-a', 3, false, 'proj-2');
    insertProcedure('previous', 'owner-a', 1, false, 'proj-1');

    const foreign = await recall('elsewhere', boundAgentId, false, boundProjectId);
    expect(foreign.diff_with).toBeNull();
    expect(JSON.stringify(foreign)).not.toContain('elsewhere goal');

    const chained = await recall('previous', boundAgentId, true, boundProjectId);
    expect(chained.version_chain.map((entry: { id: string }) => entry.id)).toEqual(['previous', 'current']);
    expect(chained.diff_with_previous.left_id).toBe('previous');
  });
});
