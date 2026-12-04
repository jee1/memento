import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { forEachSupersedeScopeMemory } from '../../repositories/memory-item-repository.js';
import { closeSupersedeTestDb, createSupersedeTestDb, insertSeedMemory, isoDaysAgo } from './supersede-test-support.js';

describe('forEachSupersedeScopeMemory (#1957)', () => {
  let db: Database.Database;

  beforeEach(async () => {
    db = await createSupersedeTestDb();
    for (let i = 0; i < 5; i += 1) insertSeedMemory(db, { id: `m${i}`, content: `기억 ${i}`, createdAt: isoDaysAgo(i + 1) });
    insertSeedMemory(db, { id: 'novec', content: '벡터 없음', createdAt: isoDaysAgo(1), vec: null });
  });

  afterEach(() => closeSupersedeTestDb(db));

  it('묶음 크기와 관계없이 벡터 있는 행을 한 번씩 방문하고 없는 행은 세기만 한다', async () => {
    for (const chunk of [1, 2, 5, 6, 100]) {
      const seen: string[] = [];
      const { withoutEmbedding } = await forEachSupersedeScopeMemory(db, (row) => seen.push(row.id), chunk);
      expect(seen.sort()).toEqual(['m0', 'm1', 'm2', 'm3', 'm4']);
      expect(withoutEmbedding).toBe(1);
    }
  });

  it('묶음 사이에 이벤트 루프를 내준다', async () => {
    const events: string[] = [];
    const tick = setImmediate(() => events.push('other-task'));
    await forEachSupersedeScopeMemory(db, (row) => events.push(row.id), 2);
    clearImmediate(tick);

    expect(events.indexOf('other-task')).toBeGreaterThan(0);
    expect(events.indexOf('other-task')).toBeLessThan(events.length - 1);
  });
});
