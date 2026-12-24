import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseMemoryLinkMode } from './memory-link-mode.js';

describe('parseMemoryLinkMode', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    [undefined, 'off'], ['', 'off'], ['  ', 'off'], ['off', 'off'], [' OFF ', 'off'], ['record', 'record'], [' Record ', 'record'],
  ])('%j 는 경고 없이 %s 다', (value, expected) => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(parseMemoryLinkMode(value)).toBe(expected);
    expect(stderr).not.toHaveBeenCalled();
  });

  it.each(['on', 'yes'])('모르는 값 %s 는 한 줄 알리고 off 다', (value) => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(parseMemoryLinkMode(value)).toBe('off');
    expect(stderr.mock.calls).toEqual([[`[CONFIG WARN] Invalid MEMENTO_MEMORY_LINK value: ${value}. Using default 'off'.\n`]]);
  });
});
