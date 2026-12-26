import { describe, expect, it } from 'vitest';
import { isExcluded } from './exclude-pattern.js';

const DEFAULTS = ['**/node_modules/**', '**/dist/**', '**/*.d.ts', '**/*.spec.ts', '**/__tests__/**'];

describe('isExcluded', () => {
  it.each([
    'packages/memento-core/src/shared/utils/network-guard.ts',
    'packages/memento-core/src/shared/validation/memory-id.ts',
    'packages/memento-core/src/shared/vector-distance.ts',
    'packages/memento-core/src/aspec.ts',
  ])('keeps the source file %s', (file) => {
    expect(isExcluded(file, DEFAULTS)).toBe(false);
  });

  it.each([
    'packages/memento-core/src/types.d.ts',
    'packages/memento-core/src/a.spec.ts',
    'packages/memento-core/dist/index.ts',
    'packages/memento-core/src/__tests__/helper.ts',
    'node_modules/x/index.ts',
  ])('skips %s', (file) => {
    expect(isExcluded(file, DEFAULTS)).toBe(true);
  });

  it('prunes excluded directories but not ones that only share a prefix', () => {
    expect(isExcluded('packages/memento-core/dist', DEFAULTS, true)).toBe(true);
    expect(isExcluded('packages/memento-core/src/distance', DEFAULTS, true)).toBe(false);
  });

  it('matches a pattern without ** as part of the path', () => {
    expect(isExcluded('packages/memento-client/src/a.ts', ['memento-client'])).toBe(true);
    expect(isExcluded('packages/memento-core/src/a.ts', ['memento-client'])).toBe(false);
  });
});
