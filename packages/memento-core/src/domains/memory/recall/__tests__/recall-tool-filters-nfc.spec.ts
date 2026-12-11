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

  it('matches an NFD context key and a nested path value against NFC conditions', () => {
    const nfcItems = [itemWithTrigger('nfc', { 오류: '권한 오류' }), { id: 'path', trigger_conditions: JSON.stringify({ params: { path: '회의록.pdf' } }) } as unknown as RecallSearchItem];
    expect(filterRecallItemsByTriggerConditions(nfcItems, undefined, { [nfd('오류')]: '권한 오류' }).map((i) => i.id)).toEqual(['nfc']);
    expect(filterRecallItemsByTriggerConditions(nfcItems, undefined, { params: { path: nfd('회의록.pdf') } }).map((i) => i.id)).toEqual(['path']);
  });

  it('matches conditions saved with \\uXXXX escapes of NFD text (Python json.dumps default)', () => {
    const escaped = JSON.stringify({ [nfd('오류')]: nfd('권한 오류') }).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
    expect(escaped).not.toMatch(/[^\x20-\x7e]/);
    const escapedItems = [{ id: 'esc', trigger_conditions: escaped } as unknown as RecallSearchItem];
    expect(filterRecallItemsByTriggerConditions(escapedItems, undefined, { 오류: '권한 오류' }).map((i) => i.id)).toEqual(['esc']);
  });

  it('does not throw when a context value has a combining mark right after a newline', () => {
    expect(() => filterRecallItemsByTriggerConditions(items, undefined, { a: '\n\u0303' })).not.toThrow();
  });

  it('matches an NFC query text against NFD values', () => {
    expect(filterRecallItemsByTriggerConditions(items, '권한').map((i) => i.id)).toEqual(['ko']);
    expect(filterRecallItemsByTriggerConditions(items, 'café').map((i) => i.id)).toEqual(['latin']);
  });
});
