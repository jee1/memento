import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ToolContext } from '../../../../tools/types.js';
import { createAnchorToolTestContext } from './anchor-tool-test-context.js';
import { GetAnchorTool } from '../get-anchor-tool.js';
import { SetAnchorTool } from '../set-anchor-tool.js';
import { ClearAnchorTool } from '../clear-anchor-tool.js';
import { SearchLocalTool } from '../search-local-tool.js';
import { RecallTool } from '../../../memory/recall/recall-tool.js';
import { RememberTool } from '../../../memory/remember/remember-tool.js';
import { sqliteRepositoryProvider } from '../../../../infrastructure/database/factories/sqlite-repository-provider.js';
import { ToolScopeForbiddenError } from '../../../../shared/errors/tool-scope-forbidden-error.js';
import type { AnchorManager } from '../../services/anchor/anchor-manager.js';

type Binding = Pick<ToolContext, 'boundAgentId' | 'boundProjectId'>;

const PROJECT_ONLY: Binding = { boundProjectId: 'proj-1' };

function text(result: { content: Array<{ text?: string }> }): string {
  return result.content[0]?.text ?? '';
}

function settle(promise: Promise<{ content: Array<{ text?: string }> }>): Promise<string> {
  return promise.then(text, (error: Error) => `error: ${error.message}`);
}

describe('agent slots follow the token scope', () => {
  let db: ToolContext['db'];
  let base: ToolContext;
  let anchorManager: AnchorManager;

  const as = (binding: Binding): ToolContext => ({ ...base, ...binding });
  const slotOf = (agentId: string) =>
    db.prepare(`SELECT memory_id FROM anchor WHERE agent_id = ? AND slot = 'A'`).get(agentId) as { memory_id: string } | undefined;

  beforeEach(async () => {
    const setup = await createAnchorToolTestContext();
    db = setup.db;
    anchorManager = setup.anchorManager;
    base = { ...setup.context, services: { ...setup.context.services, repositories: sqliteRepositoryProvider } };
    const insert = db.prepare(`INSERT INTO memory_item (id, type, content, owner_id, project_id) VALUES (?, 'semantic', ?, ?, ?)`);
    insert.run('m-a1', 'agent-a in proj-1', 'agent-a', 'proj-1');
    insert.run('m-a2', 'agent-a in proj-2', 'agent-a', 'proj-2');
    insert.run('m-b2', 'agent-b in proj-2', 'agent-b', 'proj-2');
    insert.run('m-p1', 'unowned in proj-1', null, 'proj-1');
  });

  afterEach(() => {
    db.close();
  });

  async function fillSlots(): Promise<void> {
    await anchorManager.setAnchor('agent-b', 'm-b2', 'A');
    await anchorManager.setAnchor('agent-b', 'm-p1', 'B');
    await anchorManager.setAnchor('default', 'm-a2', 'A');
    await anchorManager.setAnchor('default', 'm-a1', 'B');
    db.prepare(`INSERT INTO core_memory (core_id, agent_id, key, value) VALUES ('c1', 'default', 'k', 'core value')`).run();
    db.prepare(`INSERT INTO knowledge_vault (vault_id, agent_id, key, value) VALUES ('v1', 'default', 'k', 'vault value')`).run();
  }

  describe('a token bound only to a project', () => {
    const reads = (): Array<[string, () => Promise<string>]> => [
      ['get_anchor slot', () => settle(new GetAnchorTool().handle({ agent_id: 'agent-b', slot: 'B' }, as(PROJECT_ONLY)))],
      ['get_anchor all', () => settle(new GetAnchorTool().handle({}, as(PROJECT_ONLY)))],
      ['search_local', () => settle(new SearchLocalTool().handle({ agent_id: 'agent-b', slot: 'B', query: 'q' }, as(PROJECT_ONLY)))],
      ['recall core', () => settle(new RecallTool().handle({ type: 'core', key: 'k' }, as(PROJECT_ONLY)))],
      ['recall vault', () => settle(new RecallTool().handle({ type: 'vault', key: 'k' }, as(PROJECT_ONLY)))],
    ];

    it.each([0, 1, 2, 3, 4])('answers read %i the same whether agent slots are filled or empty', async (index) => {
      const [, read] = reads()[index]!;
      const empty = await read();
      await fillSlots();
      const filled = await read();

      expect(filled.replace(/"(query_time|search_time|execution_time|timestamp)[^,}]*/g, '')).toBe(
        empty.replace(/"(query_time|search_time|execution_time|timestamp)[^,}]*/g, ''),
      );
    });

    it('leaves agent slots unchanged', async () => {
      await fillSlots();

      await settle(new ClearAnchorTool().handle({ agent_id: 'agent-b' }, as(PROJECT_ONLY)));
      await settle(new ClearAnchorTool().handle({}, as(PROJECT_ONLY)));
      const set = await settle(new SetAnchorTool().handle({ agent_id: 'agent-b', memory_id: 'm-a1', slot: 'A' }, as(PROJECT_ONLY)));
      const remember = await settle(new RememberTool().handle({ type: 'core', key: 'k2', value: 'v2' }, as(PROJECT_ONLY)));

      expect(set).toMatch(/^error:/);
      await expect(new SetAnchorTool().handle({ agent_id: 'agent-b', memory_id: 'm-a1', slot: 'A' }, as(PROJECT_ONLY))).rejects.toBeInstanceOf(ToolScopeForbiddenError);
      expect(remember).toMatch(/^error:/);
      expect(slotOf('agent-b')).toEqual({ memory_id: 'm-b2' });
      expect(slotOf('default')).toEqual({ memory_id: 'm-a2' });
      expect(db.prepare(`SELECT COUNT(*) AS n FROM core_memory`).get()).toEqual({ n: 1 });
    });
  });

  describe('a token bound to an owner and a project', () => {
    const OWNER_PROJECT: Binding = { boundAgentId: 'agent-a', boundProjectId: 'proj-1' };

    it('reads its own slot inside the project and an outside slot as empty', async () => {
      const empty = await settle(new GetAnchorTool().handle({ slot: 'B' }, as(OWNER_PROJECT)));
      await anchorManager.setAnchor('agent-a', 'm-a1', 'A');
      await anchorManager.setAnchor('agent-a', 'm-a2', 'B');

      const inside = JSON.parse(await settle(new GetAnchorTool().handle({ slot: 'A' }, as(OWNER_PROJECT))));
      const outside = await settle(new GetAnchorTool().handle({ slot: 'B' }, as(OWNER_PROJECT)));
      const all = JSON.parse(await settle(new GetAnchorTool().handle({}, as(OWNER_PROJECT))));

      expect(inside.anchor.memory_id).toBe('m-a1');
      expect(outside).toBe(empty);
      expect(all.anchors.A.memory_id).toBe('m-a1');
      expect(all.anchors.B).toBeNull();
    });

    it('answers an outside slot in search_local like an empty slot', async () => {
      const empty = await settle(new SearchLocalTool().handle({ slot: 'B' }, as(OWNER_PROJECT)));
      await anchorManager.setAnchor('agent-a', 'm-a2', 'B');

      const outside = await settle(new SearchLocalTool().handle({ slot: 'B' }, as(OWNER_PROJECT)));

      expect(empty).toMatch(/^error:/);
      expect(outside).toBe(empty);
    });

    it('answers an outside memory in set_anchor like a missing memory', async () => {
      const missing = await settle(new SetAnchorTool().handle({ memory_id: 'm-none', slot: 'A' }, as(OWNER_PROJECT)));
      const outside = await settle(new SetAnchorTool().handle({ memory_id: 'm-a2', slot: 'A' }, as(OWNER_PROJECT)));

      expect(outside.replace('m-a2', 'ID')).toBe(missing.replace('m-none', 'ID'));
      expect(slotOf('agent-a')).toBeUndefined();
    });

    it('sets and clears its own slot', async () => {
      await settle(new SetAnchorTool().handle({ memory_id: 'm-a1', slot: 'A' }, as(OWNER_PROJECT)));
      expect(slotOf('agent-a')).toEqual({ memory_id: 'm-a1' });

      await settle(new ClearAnchorTool().handle({ slot: 'A' }, as(OWNER_PROJECT)));
      expect(slotOf('agent-a')).toBeUndefined();
    });
  });

  describe('an unbound caller', () => {
    it('keeps using any agent slot and the default core memory', async () => {
      await fillSlots();

      const slot = JSON.parse(await settle(new GetAnchorTool().handle({ agent_id: 'agent-b', slot: 'A' }, as({}))));
      const core = await settle(new RecallTool().handle({ type: 'core', key: 'k' }, as({})));
      await settle(new SetAnchorTool().handle({ agent_id: 'agent-b', memory_id: 'm-p1', slot: 'B' }, as({})));
      await settle(new ClearAnchorTool().handle({ agent_id: 'default' }, as({})));

      expect(slot.anchor.memory_id).toBe('m-b2');
      expect(core).toContain('core value');
      expect(db.prepare(`SELECT memory_id FROM anchor WHERE agent_id = 'agent-b' AND slot = 'B'`).get()).toEqual({ memory_id: 'm-p1' });
      expect(slotOf('default')).toBeUndefined();
    });

    it('keeps reading project-less memories for a header-only project', async () => {
      await fillSlots();

      const slot = JSON.parse(await settle(new GetAnchorTool().handle({ slot: 'A' }, { ...base, projectId: 'proj-1' })));

      expect(slot.anchor.memory_id).toBe('m-a2');
    });
  });
});
