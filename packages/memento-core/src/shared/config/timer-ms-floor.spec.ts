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

  it.each(['0', '-1'])('DIAGNOSTICS_INTERVAL_MS=%s 는 기본값 15000 으로 되돌리고 경고한다', async raw => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('DIAGNOSTICS_INTERVAL_MS', raw);

    const config = await loadConfig();

    expect(config.diagnosticsIntervalMs).toBe(15000);
    expect(warn.mock.calls.flat().join('\n')).toContain('DIAGNOSTICS_INTERVAL_MS');
  });

  it('WAL_CHECKPOINT_RETRY_BACKOFF_MS 와 SEARCH_REJECTION_GATE_TIMEOUT_MS 도 같은 하한을 쓴다', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('WAL_CHECKPOINT_RETRY_BACKOFF_MS', '-5');
    vi.stubEnv('SEARCH_REJECTION_GATE_TIMEOUT_MS', '0');

    const config = await loadConfig();

    expect(config.walCheckpointRetryBackoffMs).toBe(1000);
    expect(config.searchRejectionGateTimeoutMs).toBe(1500);
  });

  it('PROCEDURAL_LLM_EXTRACTOR_TIMEOUT_MS=0 은 기본값 10000 으로 되돌린다', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('PROCEDURAL_LLM_EXTRACTOR_TIMEOUT_MS', '0');

    expect((await loadConfig()).proceduralLlmExtractorTimeoutMs).toBe(10000);
  });

  it('WAL 주기와 락 모니터 주기는 0 을 그대로 두어 배치 검증이 부팅 때 거부하게 한다', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('WAL_CHECKPOINT_INTERVAL_MS', '0');
    vi.stubEnv('LOCK_MONITOR_INTERVAL_MS', '0');

    const config = await loadConfig();

    expect(config.walCheckpointIntervalMs).toBe(0);
    expect(config.lockMonitorIntervalMs).toBe(0);
  });

  it('1 이상인 값은 그대로 받고 경고하지 않는다', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('DIAGNOSTICS_INTERVAL_MS', '1');

    const config = await loadConfig();

    expect(config.diagnosticsIntervalMs).toBe(1);
    expect(warn.mock.calls.flat().join('\n')).not.toContain('DIAGNOSTICS_INTERVAL_MS');
  });

  it('WAL_CHECKPOINT_RETRY_BACKOFF_MS=0 은 즉시 재시도로 그대로 받고 경고하지 않는다', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('WAL_CHECKPOINT_RETRY_BACKOFF_MS', '0');

    expect((await loadConfig()).walCheckpointRetryBackoffMs).toBe(0);
    expect(warn.mock.calls.flat().join('\n')).not.toContain('WAL_CHECKPOINT_RETRY_BACKOFF_MS');
  });

  it('하한으로 되돌린 뒤에도 상한을 넘은 값은 상한으로 맞춘다', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('DIAGNOSTICS_INTERVAL_MS', '3000000000');

    expect((await loadConfig()).diagnosticsIntervalMs).toBe(2_147_483_647);
  });
});
