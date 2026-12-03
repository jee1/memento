import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  parseRelatedMemoriesMax,
  parseRememberRelatedMax,
  parseRememberRelatedSummaryChars,
} from '../remember-dedup-config.js';

describe('remember related config parsers (#1920)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('accepts in-range integers, including 0 for max', () => {
    expect(parseRememberRelatedMax('0')).toBe(0);
    expect(parseRememberRelatedMax(' 10 ')).toBe(10);
    expect(parseRememberRelatedSummaryChars('20')).toBe(20);
    expect(parseRememberRelatedSummaryChars('400')).toBe(400);
  });

  it('falls back to defaults on undefined and empty values without warning', () => {
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    expect(parseRememberRelatedMax(undefined)).toBe(3);
    expect(parseRememberRelatedMax('')).toBe(3);
    expect(parseRememberRelatedMax('  ')).toBe(3);
    expect(parseRememberRelatedSummaryChars(undefined)).toBe(120);
    expect(write).not.toHaveBeenCalled();
  });

  it.each(['11', '-1', '2.5', 'abc'])('warns and uses the default for max=%s', (value) => {
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    expect(parseRememberRelatedMax(value)).toBe(3);
    expect(write).toHaveBeenCalledWith(expect.stringContaining('MEMENTO_REMEMBER_RELATED_MAX'));
  });

  it.each(['19', '401', '120.5', 'many'])('warns and uses the default for chars=%s', (value) => {
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    expect(parseRememberRelatedSummaryChars(value)).toBe(120);
    expect(write).toHaveBeenCalledWith(expect.stringContaining('MEMENTO_REMEMBER_RELATED_SUMMARY_CHARS'));
  });

  it('MEMENTO_RELATED_MEMORIES_MAX 는 기본 0(끔)이고 범위 밖 값은 경고 뒤 0 이다 (#1932)', () => {
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    expect(parseRelatedMemoriesMax(undefined)).toBe(0);
    expect(parseRelatedMemoriesMax('3')).toBe(3);
    expect(write).not.toHaveBeenCalled();
    expect(parseRelatedMemoriesMax('11')).toBe(0);
    expect(write).toHaveBeenCalledWith(expect.stringContaining('MEMENTO_RELATED_MEMORIES_MAX'));
  });
});
