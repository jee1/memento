import { describe, expect, it } from 'vitest';

import { exceedsJsonDepth, jsonTextArgsExceedJsonDepth, MAX_JSON_DEPTH } from './json-depth.js';

const arrays = (depth: number): unknown => JSON.parse(`${'['.repeat(depth)}${']'.repeat(depth)}`);
const objects = (depth: number): unknown => JSON.parse(`${'{"a":'.repeat(depth)}1${'}'.repeat(depth)}`);

describe('exceedsJsonDepth', () => {
  it('accepts values up to the limit and refuses one level more', () => {
    for (const build of [arrays, objects]) {
      expect(exceedsJsonDepth(build(MAX_JSON_DEPTH))).toBe(false);
      expect(exceedsJsonDepth(build(MAX_JSON_DEPTH + 1))).toBe(true);
    }
  });

  it('counts the deepest branch, not the width', () => {
    const wide = { items: Array.from({ length: 50_000 }, (_, i) => ({ id: i, tags: ['x'] })) };
    expect(exceedsJsonDepth(wide)).toBe(false);
    expect(exceedsJsonDepth({ shallow: [1, 2], deep: arrays(MAX_JSON_DEPTH) })).toBe(true);
  });

  it('treats scalars and empty bodies as shallow', () => {
    for (const value of [undefined, null, 0, 'text', true, {}, []]) expect(exceedsJsonDepth(value)).toBe(false);
  });

  it('answers for a value much deeper than the limit', () => {
    expect(exceedsJsonDepth(arrays(100_000))).toBe(true);
  });
});

describe('jsonTextArgsExceedJsonDepth', () => {
  const deepText = JSON.stringify({ k: 1 }).replace('1', `${'['.repeat(MAX_JSON_DEPTH + 1)}${']'.repeat(MAX_JSON_DEPTH + 1)}`);

  it('looks inside arguments that carry JSON as text', () => {
    for (const key of ['steps', 'trigger_conditions', 'reflection_notes']) {
      expect(jsonTextArgsExceedJsonDepth({ content: 'x', [key]: deepText })).toBe(true);
      expect(jsonTextArgsExceedJsonDepth({ content: 'x', [key]: '{"k":[1,2]}' })).toBe(false);
    }
  });

  it('leaves other arguments and text that is not JSON to the tool', () => {
    expect(jsonTextArgsExceedJsonDepth({ content: deepText })).toBe(false);
    expect(jsonTextArgsExceedJsonDepth({ steps: '[[[not json' })).toBe(false);
    expect(jsonTextArgsExceedJsonDepth({ filters: arrays(MAX_JSON_DEPTH + 1) })).toBe(false);
  });
});
