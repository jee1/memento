import express from 'express';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createSessionStore } from '../auth/session-store.js';
import { createAuthRouter } from './auth.routes.js';

async function sessionCookie(secureCookie: boolean, proto?: string): Promise<string> {
  const app = express();
  app.set('trust proxy', 'loopback');
  app.use(
    '/auth',
    createAuthRouter({
      expectedKey: 'k',
      store: createSessionStore({ idleTtlMs: 60_000, absoluteTtlMs: 60_000 }),
      cookieName: 'sid',
      secureCookie,
    }),
  );
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/auth/session`, {
      method: 'POST',
      headers: { 'X-API-Key': 'k', ...(proto ? { 'X-Forwarded-Proto': proto } : {}) },
    });
    expect(res.status).toBe(204);
    return res.headers.get('set-cookie') ?? '';
  } finally {
    server.close();
  }
}

describe('auth.routes session cookie Secure flag', () => {
  it('marks the cookie Secure on an HTTPS request even outside production', async () => {
    expect(await sessionCookie(false, 'https')).toMatch(/;\s*Secure/i);
  });

  it('leaves plain-HTTP dev requests without Secure so localhost login keeps working', async () => {
    expect(await sessionCookie(false)).not.toMatch(/;\s*Secure/i);
  });

  it('always marks Secure when configured', async () => {
    expect(await sessionCookie(true)).toMatch(/;\s*Secure/i);
  });
});

describe('#1126: 대시보드 로그인 키는 설정 값 검증을 거친다', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    vi.restoreAllMocks();
  });

  async function signInWithConfiguredKey(env: Record<string, string>, presentedKey: string): Promise<number> {
    vi.resetModules();
    for (const [key, value] of Object.entries(env)) {
      vi.stubEnv(key, value);
    }
    const { logger, mementoConfig } = await import('@memento/core');
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const app = express();
    app.use(
      '/auth',
      createAuthRouter({
        expectedKey: mementoConfig.adminApiKey,
        store: createSessionStore({ idleTtlMs: 60_000, absoluteTtlMs: 60_000 }),
        cookieName: 'sid',
        secureCookie: false,
      }),
    );
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/auth/session`, {
        method: 'POST',
        headers: { 'X-API-Key': presentedKey },
      });
      return res.status;
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }

  it('ADMIN_API_KEY 가 다른 환경변수 이름이면 그 문자열로 세션을 만들지 않는다', async () => {
    const status = await signInWithConfiguredKey(
      { MEMENTO_ALLOW_INSECURE_HTTP_ADMIN: 'false', ADMIN_API_KEY: 'MEMENTO_ALLOW_INSECURE_HTTP_ADMIN' },
      'MEMENTO_ALLOW_INSECURE_HTTP_ADMIN',
    );

    expect(status).toBe(401);
  });

  it('진짜 비밀이면 세션을 만든다', async () => {
    const secret = 'dashboard-login-secret-0123456789abcdef';
    expect(await signInWithConfiguredKey({ ADMIN_API_KEY: secret }, secret)).toBe(204);
  });
});
