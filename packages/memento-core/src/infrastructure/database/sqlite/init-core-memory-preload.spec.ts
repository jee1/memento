/**
 * #2038 — 부팅 선적재는 `coreMemoryCacheKey` 와 같은 키로 캐시에 싣는다.
 * 옛 꼴(`${agent_id}:${key}`)이면 ('a:b','c') 와 ('a','b:c') 가 한 칸을 나눠 쓴다.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { coreMemoryCacheKey, getCoreMemoryCache } from '../../../domains/memory/services/core-memory-cache-service.js';
import { closeDatabase, initializeDatabase } from './init.js';

describe('always_load core preload at boot', () => {
  const dir = mkdtempSync(join(tmpdir(), 'memento-2038-'));

  afterEach(() => {
    getCoreMemoryCache().clear();
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps agent ids containing ":" or "\\" in separate cache slots', async () => {
    const path = join(dir, 'memory.db');
    const slots: Array<[agent: string, key: string]> = [['a:b', 'c'], ['a', 'b:c'], ['a\\', 'k']];
    const db = await initializeDatabase(path);
    const insert = db.prepare(
      'INSERT INTO core_memory (core_id, agent_id, key, value, always_load) VALUES (?, ?, ?, ?, 1)',
    );
    slots.forEach(([agent, key], i) => insert.run(`core_${i}`, agent, key, `value_${i}`));
    closeDatabase(db);
    getCoreMemoryCache().clear();

    closeDatabase(await initializeDatabase(path));

    const cache = getCoreMemoryCache();
    slots.forEach(([agent, key], i) => {
      expect(cache.get(coreMemoryCacheKey(agent, key))?.value).toBe(`value_${i}`);
    });
    expect(cache.size()).toBe(slots.length);
  });
});
