import { describe, expect, it } from 'vitest';
import { filterRecallItemsByTriggerConditions } from '../recall-tool-filters.js';
import type { RecallSearchItem } from '../recall-tool-types.js';

const nfd = (text: string) => text.normalize('NFD');

function itemWithTrigger(id: string, conditions: Record<string, string>): RecallSearchItem {
  return { id, trigger_conditions: JSON.stringify(conditions) } as unknown as RecallSearchItem;
}

describe('filterRecallItemsByTriggerConditions with trigger conditions saved as NFD (#2026)', () => {
  const items = [
    itemWithTrigger('ko', { [nfd('오류')]: nfd('권한 오류') }),
    itemWithTrigger('latin', { error_type: nfd('café timeout') }),
  ];

  it('matches an NFC context against NFD keys and values', () => {
    expect(filterRecallItemsByTriggerConditions(items, undefined, { 오류: '권한 오류' }).map((i) => i.id)).toEqual(['ko']);
    expect(filterRecallItemsByTriggerConditions(items, undefined, { error_type: 'café timeout' }).map((i) => i.id)).toEqual(['latin']);
  });

  it('matches an NFC query text against NFD values', () => {
    expect(filterRecallItemsByTriggerConditions(items, '권한').map((i) => i.id)).toEqual(['ko']);
    expect(filterRecallItemsByTriggerConditions(items, 'café').map((i) => i.id)).toEqual(['latin']);
  });
});
