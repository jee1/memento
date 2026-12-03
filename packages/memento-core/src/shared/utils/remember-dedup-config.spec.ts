import { describe, expect, it, vi, afterEach } from 'vitest';
import { LOCAL_EMBEDDING_MODEL } from '../config/embedding-models.js';

const DEDUP_DEFAULT = LOCAL_EMBEDDING_MODEL.memorySimilarity.rememberDedup;
import {
  parseRememberDedupLexicalFloor,
  parseRememberDedupMode,
  parseRememberDedupThreshold,
  parseRememberMergeFactFloor,
  parseRememberMergeWordFloor,
} from './remember-dedup-config.js';

describe('parseRememberDedupThreshold', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('defaults to the local embedding model value when unset', () => {
    expect(parseRememberDedupThreshold(undefined)).toBe(DEDUP_DEFAULT);
    expect(parseRememberDedupThreshold('')).toBe(DEDUP_DEFAULT);
  });

  it('accepts valid values in (0, 1]', () => {
    expect(parseRememberDedupThreshold('0.85')).toBe(0.85);
    expect(parseRememberDedupThreshold('1')).toBe(1);
    expect(parseRememberDedupThreshold('  0.5  ')).toBe(0.5);
  });

  it('falls back to the default for invalid values', () => {
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(parseRememberDedupThreshold('0')).toBe(DEDUP_DEFAULT);
    expect(parseRememberDedupThreshold('1.5')).toBe(DEDUP_DEFAULT);
    expect(parseRememberDedupThreshold('abc')).toBe(DEDUP_DEFAULT);
    expect(stderrSpy).toHaveBeenCalled();
  });
});

describe('parseRememberDedupMode', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('defaults to warn when unset', () => {
    expect(parseRememberDedupMode(undefined)).toBe('warn');
    expect(parseRememberDedupMode('')).toBe('warn');
  });

  it('accepts warn, strict, off (case-insensitive)', () => {
    expect(parseRememberDedupMode('warn')).toBe('warn');
    expect(parseRememberDedupMode('STRICT')).toBe('strict');
    expect(parseRememberDedupMode('  off  ')).toBe('off');
  });

  it('falls back to warn for invalid values', () => {
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(parseRememberDedupMode('legacy')).toBe('warn');
    expect(stderrSpy).toHaveBeenCalled();
  });
});

describe('parseRememberDedupLexicalFloor', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('defaults to 0.3 when unset', () => {
    expect(parseRememberDedupLexicalFloor(undefined)).toBe(0.3);
    expect(parseRememberDedupLexicalFloor('')).toBe(0.3);
  });

  it('accepts valid values in [0, 1] including 0', () => {
    expect(parseRememberDedupLexicalFloor('0')).toBe(0);
    expect(parseRememberDedupLexicalFloor('0.3')).toBe(0.3);
    expect(parseRememberDedupLexicalFloor('1')).toBe(1);
  });

  it('falls back to 0.3 for invalid values', () => {
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(parseRememberDedupLexicalFloor('-0.1')).toBe(0.3);
    expect(parseRememberDedupLexicalFloor('1.5')).toBe(0.3);
    expect(parseRememberDedupLexicalFloor('abc')).toBe(0.3);
    expect(stderrSpy).toHaveBeenCalled();
  });
});

describe('parseRememberMergeFactFloor, parseRememberMergeWordFloor (#1923)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('defaults to 1 for the fact floor and 1 for the word floor when unset', () => {
    expect(parseRememberMergeFactFloor(undefined)).toBe(1);
    expect(parseRememberMergeFactFloor('')).toBe(1);
    expect(parseRememberMergeWordFloor(undefined)).toBe(1);
    expect(parseRememberMergeWordFloor('')).toBe(1);
  });

  it('accepts valid values in [0, 1] including 0', () => {
    expect(parseRememberMergeFactFloor('0')).toBe(0);
    expect(parseRememberMergeFactFloor('0.9')).toBe(0.9);
    expect(parseRememberMergeWordFloor('0.5')).toBe(0.5);
    expect(parseRememberMergeWordFloor('0.9')).toBe(0.9);
  });

  it('falls back to the default for invalid values', () => {
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(parseRememberMergeFactFloor('-0.1')).toBe(1);
    expect(parseRememberMergeFactFloor('abc')).toBe(1);
    expect(parseRememberMergeWordFloor('2')).toBe(1);
    expect(stderrSpy).toHaveBeenCalled();
  });
});
