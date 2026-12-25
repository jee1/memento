import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  getConsolidationMode,
  resetConsolidationModeConfigForTests
} from '../consolidation-mode-config.js';

describe('consolidation-mode-config', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    resetConsolidationModeConfigForTests();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetConsolidationModeConfigForTests();
  });

  it.each([undefined, '', '  '])('defaults to link without a warning when unset or blank (%j)', value => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.stubEnv('CONSOLIDATION_MODE', value);
    expect(getConsolidationMode()).toBe('link');
    expect(stderr).not.toHaveBeenCalled();
    stderr.mockRestore();
  });

  it.each(['link', 'summarize'] as const)('returns %s when set', mode => {
    vi.stubEnv('CONSOLIDATION_MODE', mode);
    expect(getConsolidationMode()).toBe(mode);
  });

  it('warns once and falls back to link for invalid values', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.stubEnv('CONSOLIDATION_MODE', 'bogus');
    expect(getConsolidationMode()).toBe('link');
    expect(getConsolidationMode()).toBe('link');
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(String(stderr.mock.calls[0]?.[0])).toContain('[CONFIG WARN]');
  });
});
