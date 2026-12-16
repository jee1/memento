import type Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@memento/core', async importOriginal => ({
  ...(await importOriginal<typeof import('@memento/core')>()),
  selectInjectionRecordIds: (_db: unknown, _scope: unknown, ids: string[]) => new Set(ids.filter(id => id.startsWith('mine'))),
}));

const { buildInjectionDetails } = await import('./agent.routes.injection.js');

function dbWith(selected: Array<{ memory_id: string; token_estimate: number }>): Database.Database {
  const extra = JSON.stringify({
    injection_id: 'i1',
    selected,
    token_used: selected.reduce((sum, item) => sum + item.token_estimate, 0),
  });
  return {
    prepare: () => ({ all: () => [{ event_type: 'agent.injection.completed', created_at: 't', extra_data: extra }] }),
  } as unknown as Database.Database;
}

const items = [{ memory_id: 'mine-1', token_estimate: 10 }, { memory_id: 'other-1', token_estimate: 7 }];

describe('buildInjectionDetails token_used', () => {
  it('묶인 읽기는 보여 주는 고른 항목만큼만 센다', () => {
    const { injections } = buildInjectionDetails(dbWith(items), 's1', { agentId: 'a' } as never);
    expect(injections[0]?.token_used).toBe(10);
  });

  it('거른 항목이 없거나 묶이지 않은 읽기는 기록한 값을 그대로 준다', () => {
    expect(buildInjectionDetails(dbWith([items[0]!]), 's1', { agentId: 'a' } as never).injections[0]?.token_used).toBe(10);
    expect(buildInjectionDetails(dbWith(items), 's1').injections[0]?.token_used).toBe(17);
  });
});
