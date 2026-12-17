import { describe, expect, it, vi } from 'vitest';

import { authFailureHint, cleanServerText, resolveCliApiKey } from './api-key.js';

describe('resolveCliApiKey', () => {
  it.each([
    [{ MEMENTO_API_KEY: ' own ', ADMIN_API_KEY: 'admin' }, {}, 'own'],
    [{ ADMIN_API_KEY: ' admin ' }, {}, 'admin'],
    [{ MEMENTO_API_KEY: '', ADMIN_API_KEY: 'admin' }, {}, 'admin'],
    [{ MEMENTO_API_KEY: '', ADMIN_API_KEY: 'admin' }, { blankBlocksFallback: true }, undefined],
    [{ ADMIN_API_KEY: 'admin' }, { allowAdminKey: false }, undefined],
    [{ ADMIN_API_KEY: '  ' }, {}, undefined],
  ] as const)('%j %j 는 %s', (env, policy, expected) => {
    expect(resolveCliApiKey(env, { ...policy, warn: () => {} })).toBe(expected);
  });

  it('ADMIN_API_KEY 를 쓸 때만 키 값 없이 알린다', () => {
    const warn = vi.fn();
    resolveCliApiKey({ MEMENTO_API_KEY: 'own-value' }, { warn });
    expect(warn).not.toHaveBeenCalled();

    resolveCliApiKey({ ADMIN_API_KEY: 'admin-value' }, { warn });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain('MEMENTO_API_KEY');
    expect(warn.mock.calls[0]![0]).not.toContain('admin-value');
  });
});

describe('cleanServerText', () => {
  it('한 줄, 200자 이하이고 보낸 키를 가린다', () => {
    const cleaned = cleanServerText(`first\nsecond the-key ${'x'.repeat(300)}`, 'the-key');

    expect(cleaned).toContain('first second ***');
    expect(cleaned).toHaveLength(200);
    expect(cleaned.endsWith('…')).toBe(true);
  });
});

describe('authFailureHint', () => {
  it('폴백으로 보낸 키가 거절되면 ADMIN_API_KEY 를 보냈다고 말한다', () => {
    const hint = authFailureHint(401, 'admin-value', { ADMIN_API_KEY: 'admin-value' });

    expect(hint).toContain('ADMIN_API_KEY 를 보냈지만');
    expect(hint).not.toContain('admin-value');
  });
});
