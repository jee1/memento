import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { MemoryInjectionPrompt } from '../memory-injection-prompt.js';
import { setupTestDatabase, cleanupTestDatabase } from '../../../../test/helpers/test-database.js';
import { createHybridSearchEngine } from '../../../search/algorithms/hybrid-search-engine.js';
import { MemoryEmbeddingService } from '../../../embedding/services/memory-embedding-service.js';
import { sqliteRepositoryProvider } from '../../../../infrastructure/database/factories/sqlite-repository-provider.js';
import { AnchorCacheService } from '../../../anchor/services/anchor/anchor-cache-service.js';
import { AnchorSearchService } from '../../../anchor/services/anchor/anchor-search-service.js';
import { AnchorManager } from '../../../anchor/services/anchor/anchor-manager.js';
import { mementoConfig } from '../../../../shared/config/index.js';
import type { ToolContext } from '../../../../tools/types.js';

describe('memory_injection automatic anchor follows the token scope', () => {
  let db: Database.Database;
  let context: ToolContext;
  let previous: boolean;

  beforeEach(async () => {
    db = await setupTestDatabase();
    const embeddingService = new MemoryEmbeddingService();
    const hybridSearchEngine = createHybridSearchEngine(sqliteRepositoryProvider, undefined, embeddingService);
    const cacheService = new AnchorCacheService();
    cacheService.setDatabase(db);
    const searchService = new AnchorSearchService(cacheService);
    searchService.setDatabase(db);
    const anchorManager = new AnchorManager(cacheService, searchService);
    anchorManager.setDatabase(db);
    context = { db, services: { repositories: sqliteRepositoryProvider, hybridSearchEngine, embeddingService, anchorManager } };
    db.prepare(
      `INSERT INTO memory_item (id, type, content, importance, owner_id, project_id) VALUES ('m-a1', 'semantic', 'zephyr lantern harbor notes', 0.9, 'agent-a', 'proj-1')`,
    ).run();
    previous = mementoConfig.autoSetAnchorDefault;
    mementoConfig.autoSetAnchorDefault = true;
  });

  afterEach(async () => {
    mementoConfig.autoSetAnchorDefault = previous;
    await cleanupTestDatabase(db);
  });

  const slots = () => db.prepare(`SELECT agent_id, memory_id FROM anchor ORDER BY agent_id`).all();

  it.each([
    ['an unbound caller uses the default slot', {}, [{ agent_id: 'default', memory_id: 'm-a1' }]],
    ['an agent-bound token uses its own slot', { boundAgentId: 'agent-a', boundProjectId: 'proj-1' }, [{ agent_id: 'agent-a', memory_id: 'm-a1' }]],
    ['a token bound only to a project sets no slot', { boundProjectId: 'proj-1' }, []],
  ])('%s', async (_label, binding, expected) => {
    await new MemoryInjectionPrompt().handle({ query: 'zephyr lantern harbor' }, { ...context, ...binding });

    expect(slots()).toEqual(expected);
  });
});
