import { afterEach, describe, expect, it, vi } from 'vitest';

async function loadConfig() {
  vi.resetModules();
  return (await import('./index.js')).mementoConfig;
}

describe('타이머 ms 설정 하한 (#2046)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each(['0', '-1'])('DIAGNOSTICS_INTERVAL_MS=%s 는 1ms 로 맞추고 경고한다', async raw => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('DIAGNOSTICS_INTERVAL_MS', raw);

    const config = await loadConfig();

    expect(config.diagnosticsIntervalMs).toBe(1);
    expect(warn.mock.calls.flat().join('\n')).toContain('DIAGNOSTICS_INTERVAL_MS');
  });

  it('WAL_CHECKPOINT_RETRY_BACKOFF_MS 와 SEARCH_REJECTION_GATE_TIMEOUT_MS 도 같은 하한을 쓴다', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('WAL_CHECKPOINT_RETRY_BACKOFF_MS', '-5');
    vi.stubEnv('SEARCH_REJECTION_GATE_TIMEOUT_MS', '0');

    const config = await loadConfig();

    expect(config.walCheckpointRetryBackoffMs).toBe(1);
    expect(config.searchRejectionGateTimeoutMs).toBe(1);
  });

  it('1 이상인 값은 그대로 받고 경고하지 않는다', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('DIAGNOSTICS_INTERVAL_MS', '1');

    const config = await loadConfig();

    expect(config.diagnosticsIntervalMs).toBe(1);
    expect(warn.mock.calls.flat().join('\n')).not.toContain('DIAGNOSTICS_INTERVAL_MS');
  });
});
