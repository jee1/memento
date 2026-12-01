import { afterEach, describe, it, expect, vi } from 'vitest';
import {
  isHttpBindHostRemotelyReachable,
  canonicalizeHttpBindHostForListen,
  formatHttpBindHostForUrl,
  evaluateMementoHttpSecurityStartup,
  MementoHttpSecurityStartupError
} from './http-bind-policy.js';

describe('http-bind-policy', () => {
  describe('canonicalizeHttpBindHostForListen', () => {
    it('strips bracketed IPv6 for Node listen()', () => {
      expect(canonicalizeHttpBindHostForListen('[::1]')).toBe('::1');
      expect(canonicalizeHttpBindHostForListen('  [::1]  ')).toBe('::1');
    });

    it('passes through IPv4 and bare IPv6', () => {
      expect(canonicalizeHttpBindHostForListen('127.0.0.1')).toBe('127.0.0.1');
      expect(canonicalizeHttpBindHostForListen('::1')).toBe('::1');
    });
  });

  describe('formatHttpBindHostForUrl', () => {
    it('wraps IPv6 listen form in brackets for URLs', () => {
      expect(formatHttpBindHostForUrl('::1')).toBe('[::1]');
      expect(formatHttpBindHostForUrl('[::1]')).toBe('[::1]');
    });

    it('does not wrap IPv4', () => {
      expect(formatHttpBindHostForUrl('127.0.0.1')).toBe('127.0.0.1');
    });
  });

  describe('isHttpBindHostRemotelyReachable', () => {
    it('treats loopback hosts as not remotely reachable', () => {
      expect(isHttpBindHostRemotelyReachable('127.0.0.1')).toBe(false);
      expect(isHttpBindHostRemotelyReachable('127.0.1.1')).toBe(false);
      expect(isHttpBindHostRemotelyReachable('127.255.255.255')).toBe(false);
      expect(isHttpBindHostRemotelyReachable('localhost')).toBe(false);
      expect(isHttpBindHostRemotelyReachable('::1')).toBe(false);
      expect(isHttpBindHostRemotelyReachable('[::1]')).toBe(false);
      expect(isHttpBindHostRemotelyReachable('::ffff:127.0.0.1')).toBe(false);
    });

    it('treats all-interfaces and other addresses as reachable', () => {
      expect(isHttpBindHostRemotelyReachable('0.0.0.0')).toBe(true);
      expect(isHttpBindHostRemotelyReachable('::')).toBe(true);
      expect(isHttpBindHostRemotelyReachable('192.168.1.1')).toBe(true);
      expect(isHttpBindHostRemotelyReachable('128.0.0.1')).toBe(true);
    });
  });

  describe('MementoHttpSecurityStartupError', () => {
    it('exposes stable code and name', () => {
      const err = new MementoHttpSecurityStartupError('test message');
      expect(err).toBeInstanceOf(Error);
      expect(err.name).toBe('MementoHttpSecurityStartupError');
      expect(err.message).toBe('test message');
      expect(err.code).toBe('MEMENTO_HTTP_SECURITY_STARTUP');
    });
  });

  describe('evaluateMementoHttpSecurityStartup', () => {
    const STRONG_KEY = 'dashboard-key-0123456789abcdef0123456789';
    const SHORT_KEY = 'short-dashboard-key';
    const NAME_SHAPED_KEY = 'SOME_UNSET_SETTING_NAME_THAT_IS_LONG';
    const REMOTE_HOSTS = ['0.0.0.0', '::', '192.168.0.10'];
    const LOOPBACK_HOSTS = ['127.0.0.1', '::1', 'localhost'];

    const evaluate = (overrides: Partial<Parameters<typeof evaluateMementoHttpSecurityStartup>[0]>) =>
      evaluateMementoHttpSecurityStartup({
        httpListenHost: '127.0.0.1',
        adminApiKey: undefined,
        apiTokens: [],
        allowInsecureHttpAdmin: false,
        ...overrides,
      });

    describe('#1126: 설정 값에서 기동 판단까지', () => {
      afterEach(() => {
        vi.unstubAllEnvs();
        vi.resetModules();
      });

      it('비루프백 바인드에서 ADMIN_API_KEY 가 다른 환경변수 이름뿐이면 기동을 거부한다', async () => {
        vi.resetModules();
        vi.stubEnv('MEMENTO_ALLOW_INSECURE_HTTP_ADMIN', 'false');
        vi.stubEnv('ADMIN_API_KEY', 'MEMENTO_ALLOW_INSECURE_HTTP_ADMIN');
        vi.stubEnv('MEMENTO_API_TOKENS', '');
        vi.stubEnv('MEMENTO_HTTP_BIND_HOST', '0.0.0.0');
        const { logger } = await import('../utils/logger.js');
        vi.spyOn(logger, 'error').mockImplementation(() => undefined);
        const { mementoConfig } = await import('../config/index.js');

        expect(
          evaluateMementoHttpSecurityStartup({
            httpListenHost: mementoConfig.httpListenHost,
            adminApiKey: mementoConfig.adminApiKey,
            apiTokens: mementoConfig.apiTokens,
            allowInsecureHttpAdmin: mementoConfig.allowInsecureHttpAdmin,
          }).violation,
        ).not.toBeNull();
      });
    });

    describe('약한 대시보드 키', () => {
      for (const [label, key] of [
        ['32자 미만', SHORT_KEY],
        ['환경 변수 이름 모양', NAME_SHAPED_KEY],
      ] as const) {
        it(`${label}: 밖으로 여는 바인드는 거부한다`, () => {
          for (const host of REMOTE_HOSTS) {
            expect(evaluate({ httpListenHost: host, adminApiKey: key }).violation).toContain('ADMIN_API_KEY');
          }
        });

        it(`${label}: 토큰이나 insecure 허용이 있어도 밖으로 여는 바인드는 거부한다`, () => {
          const tokens = [{ id: 'tools-1', secret: STRONG_KEY, scopes: ['tools:invoke'] }];
          expect(evaluate({ httpListenHost: '0.0.0.0', adminApiKey: key, apiTokens: tokens }).violation).not.toBeNull();
          expect(evaluate({ httpListenHost: '0.0.0.0', adminApiKey: key, allowInsecureHttpAdmin: true }).violation).not.toBeNull();
        });

        it(`${label}: 루프백 바인드는 기동하고 경고한다`, () => {
          for (const host of LOOPBACK_HOSTS) {
            const result = evaluate({ httpListenHost: host, adminApiKey: key });
            expect(result.violation).toBeNull();
            expect(result.warnings.join('\n')).toContain('ADMIN_API_KEY');
          }
        });

        it(`${label}: 거부와 경고 문구에 키 값이 없다`, () => {
          const remote = evaluate({ httpListenHost: '0.0.0.0', adminApiKey: key });
          const loopback = evaluate({ httpListenHost: '127.0.0.1', adminApiKey: key });
          expect([remote.violation, ...remote.warnings, ...loopback.warnings].join('\n')).not.toContain(key);
        });
      }

      it('31자는 약한 키, 32자는 정상 키다', () => {
        const key31 = 'a'.repeat(31);
        const key32 = 'a'.repeat(32);
        expect(evaluate({ httpListenHost: '0.0.0.0', adminApiKey: key31 }).violation).toContain('ADMIN_API_KEY');
        expect(evaluate({ httpListenHost: '127.0.0.1', adminApiKey: key31 }).warnings).toHaveLength(1);
        expect(evaluate({ httpListenHost: '0.0.0.0', adminApiKey: key32 })).toEqual({ violation: null, warnings: [] });
        expect(evaluate({ httpListenHost: '127.0.0.1', adminApiKey: key32 })).toEqual({ violation: null, warnings: [] });
      });

      it('앞뒤 공백은 길이에 넣지 않는다', () => {
        const padded = `${' '.repeat(12)}${'a'.repeat(31)}${' '.repeat(12)}`;
        expect(padded.length).toBeGreaterThan(32);
        expect(evaluate({ httpListenHost: '0.0.0.0', adminApiKey: padded }).violation).toContain('ADMIN_API_KEY');
      });

      it('32자 이상 정상 키는 어디서나 경고 없이 통과한다', () => {
        for (const host of [...REMOTE_HOSTS, ...LOOPBACK_HOSTS]) {
          expect(evaluate({ httpListenHost: host, adminApiKey: STRONG_KEY })).toEqual({ violation: null, warnings: [] });
        }
      });

      it('길이는 UTF-16 단위가 아니라 글자 수로 잰다', () => {
        expect(evaluate({ httpListenHost: '0.0.0.0', adminApiKey: '🔑'.repeat(16) }).violation).toContain('ADMIN_API_KEY');
      });

      it('밑줄 없는 대문자 16진수 키는 이름 모양으로 보지 않는다', () => {
        expect(evaluate({ httpListenHost: '0.0.0.0', adminApiKey: 'DEADBEEF'.repeat(5) })).toEqual({
          violation: null,
          warnings: [],
        });
      });
    });

    it('키 없는 루프백 바인드는 기동한다', () => {
      for (const host of [...LOOPBACK_HOSTS, '127.0.1.1']) {
        expect(evaluate({ httpListenHost: host })).toEqual({ violation: null, warnings: [] });
      }
    });

    it('insecure 허용이면 키 없이 밖으로 열 수 있다', () => {
      expect(evaluate({ httpListenHost: '0.0.0.0', allowInsecureHttpAdmin: true }).violation).toBeNull();
    });

    it('대시보드 키 없이 토큰만 있으면 밖으로 열 수 있다', () => {
      const tokens = [{ id: 'tools-1', secret: STRONG_KEY, scopes: ['tools:invoke'] }];
      expect(evaluate({ httpListenHost: '0.0.0.0', apiTokens: tokens }).violation).toBeNull();
    });

    it('키도 토큰도 insecure 허용도 없이 밖으로 열면 거부한다', () => {
      expect(evaluate({ httpListenHost: '0.0.0.0' }).violation).toContain('MEMENTO_API_TOKENS');
    });
  });
});
