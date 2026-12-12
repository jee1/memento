import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import type { ToolContext } from '../../../../tools/types.js';
import { RememberTool } from '../remember-tool.js';
import { RecallTool } from '../../recall/recall-tool.js';
import { setupTestDatabase, cleanupTestDatabase } from '../../../../test/helpers/test-database.js';
import { sqliteRepositoryProvider } from '../../../../infrastructure/database/factories/sqlite-repository-provider.js';
import { getCoreMemoryCache } from '../../services/core-memory-cache-service.js';
import { ToolScopeForbiddenError } from '../../../../shared/errors/tool-scope-forbidden-error.js';

type Binding = Pick<ToolContext, 'boundAgentId' | 'boundProjectId' | 'agentId'>;

const settle = (p: Promise<{ content: Array<{ text?: string }> }>) =>
  p.then((r) => r.content[0]?.text ?? '', (e: Error) => `error: ${e.name}: ${e.message}`);

describe('core and vault memory follow the token agent', () => {
  let db: Database.Database;
  let base: ToolContext;

  const as = (binding: Binding): ToolContext => ({ ...base, ...binding });
  const rows = (table: 'core_memory' | 'knowledge_vault') =>
    db.prepare(`SELECT agent_id, key, value FROM ${table} ORDER BY agent_id, key, value`).all();
  const remember = (type: 'core' | 'vault', key: string, value: string, binding: Binding) =>
    settle(new RememberTool().handle({ type, key, value }, as(binding)));
  const recall = (type: 'core' | 'vault', key: string, binding: Binding) =>
    settle(new RecallTool().handle({ type, key }, as(binding)));

  beforeEach(async () => {
    db = await setupTestDatabase();
    getCoreMemoryCache().clear();
    base = { db, services: { repositories: sqliteRepositoryProvider } } as ToolContext;
    db.prepare(`INSERT INTO core_memory (core_id, agent_id, key, value) VALUES ('c0', 'default', 'shared', 'operator core')`).run();
    db.prepare(`INSERT INTO knowledge_vault (vault_id, agent_id, key, value) VALUES ('v0', 'default', 'shared', 'operator vault')`).run();
  });

  afterEach(async () => {
    getCoreMemoryCache().clear();
    await cleanupTestDatabase(db);
  });

  describe.each([
    ['an unbound caller', {}, 'default'],
    ['an unbound caller with an agent header', { agentId: 'header-agent' }, 'default'],
  ] as Array<[string, Binding, string]>)('%s', (_label, binding, slot) => {
    it.each(['core', 'vault'] as const)('stores and reads %s in the operator slot', async (type) => {
      await remember(type, 'k', `${type} value`, binding);

      expect(await recall(type, 'k', binding)).toContain(`${type} value`);
      expect(rows(type === 'core' ? 'core_memory' : 'knowledge_vault')).toContainEqual({ agent_id: slot, key: 'k', value: `${type} value` });
    });
  });

  describe.each([
    ['a token bound to an owner', { boundAgentId: 'agent-a' }],
    ['a token bound to an owner and a project', { boundAgentId: 'agent-a', boundProjectId: 'proj-1' }],
  ] as Array<[string, Binding]>)('%s', (_label, binding) => {
    it.each(['core', 'vault'] as const)('stores and reads %s in its own agent slot', async (type) => {
      const table = type === 'core' ? 'core_memory' : 'knowledge_vault';
      const operator = rows(table);

      await remember(type, 'k', `${type} value`, binding);

      expect(await recall(type, 'k', binding)).toContain(`${type} value`);
      expect(rows(table)).toEqual([{ agent_id: 'agent-a', key: 'k', value: `${type} value` }, ...operator]);
    });

    it.each(['core', 'vault'] as const)('keeps its %s keys apart from the operator slot', async (type) => {
      const table = type === 'core' ? 'core_memory' : 'knowledge_vault';
      const fresh = await remember(type, 'fresh', 'mine', binding);
      const shared = await remember(type, 'shared', 'mine', binding);

      const strip = (text: string) =>
        text.replace(/"(memory_id|core_id|vault_id|created_at|updated_at|timestamp|execution_time|key)"[^,}]*/g, '').replace(/(core|vault)_\d+_[a-z0-9]+/g, 'ID');
      expect(strip(shared)).toBe(strip(fresh));
      expect(await recall(type, 'shared', binding)).not.toContain(`operator ${type}`);
      expect(rows(table)).toContainEqual({ agent_id: 'default', key: 'shared', value: `operator ${type}` });
      expect(rows(table).filter((row) => (row as { agent_id: string }).agent_id === 'default')).toHaveLength(1);
    });
  });

  it('keeps core keys of agents whose ids contain a colon apart', async () => {
    await settle(new RememberTool().handle({ type: 'core', key: 'c', value: 'value of a:b', always_load: true }, as({ boundAgentId: 'a:b' })));
    await settle(new RememberTool().handle({ type: 'core', key: 'b:c', value: 'value of a', always_load: true }, as({ boundAgentId: 'a' })));

    expect(await recall('core', 'b:c', { boundAgentId: 'a' })).toContain('value of a');
    expect(await recall('core', 'c', { boundAgentId: 'a:b' })).toContain('value of a:b');
    expect(await recall('core', 'b:c', { boundAgentId: 'a' })).not.toContain('value of a:b');
  });

  describe('a token bound only to a project', () => {
    it.each(['core', 'vault'] as const)('refuses %s writes as out of scope and reads nothing', async (type) => {
      const table = type === 'core' ? 'core_memory' : 'knowledge_vault';
      const before = rows(table);

      const write = await remember(type, 'k', 'x', { boundProjectId: 'proj-1' });

      expect(write).toMatch(new RegExp(`^error: ${ToolScopeForbiddenError.name}:`));
      expect(await recall(type, 'shared', { boundProjectId: 'proj-1' })).not.toContain(`operator ${type}`);
      expect(rows(table)).toEqual(before);
    });
  });
});
