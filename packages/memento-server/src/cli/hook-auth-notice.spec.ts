import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { runClaudeCodeHook } from '@memento/agent-integration';

import { runAgentHookCommand } from './agent-hook-command.js';

describe('hook 의 인증 거절 안내', () => {
  let status = 401;
  let reasonCode = 'AUTH_FAILED';
  let server: Server;
  let configDir: string;

  beforeAll(async () => {
    server = createServer((_req, res) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ reason_code: reasonCode }));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    configDir = await mkdtemp(join(tmpdir(), 'memento-hook-401-'));
    const address = server.address() as { port: number };
    await writeFile(join(configDir, 'server.json'), JSON.stringify({
      port: address.port, pid: process.pid, startedAt: new Date().toISOString(),
    }));
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await new Promise((done) => server.close(done));
    await rm(configDir, { recursive: true, force: true });
  });

  async function runSessionStart(apiKey: string): Promise<string> {
    vi.stubEnv('MEMENTO_CONFIG_DIR', configDir);
    vi.stubEnv('MEMENTO_API_KEY', apiKey);
    vi.stubEnv('ADMIN_API_KEY', '');
    const written: string[] = [];
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    try {
      const code = await runAgentHookCommand(runClaudeCodeHook, Readable.from([JSON.stringify({
        hook_event_name: 'SessionStart', session_id: 's1', cwd: configDir, source: 'startup',
      })]));
      expect(code).toBe(0);
    } finally {
      stderr.mockRestore();
    }
    return written.join('');
  }

  it.each([
    ['', 'API key 를 보내지 않았습니다'],
    ['wrong-value', 'MEMENTO_API_TOKENS 에 없습니다'],
  ])('401 은 키 "%s" 에 맞는 안내를 stderr 에 적고 exit 0 이다', async (apiKey, hint) => {
    status = 401;
    reasonCode = 'AUTH_FAILED';

    const written = await runSessionStart(apiKey);

    expect(written).toContain(hint);
    expect(written).not.toContain('wrong-value');
  });

  it.each(['FORBIDDEN', 'AGENT_ID_MISMATCH', 'PROJECT_ID_MISMATCH'])(
    '403 %s 은 AUTH_FAILED 로 적고 권한 안내를 낸다',
    async (code) => {
      status = 403;
      reasonCode = code;

      const written = await runSessionStart('key-value');

      expect(written).toContain('Memento capture degraded: AUTH_FAILED');
      expect(written).toContain('바인딩이 이 요청을 허용하지 않습니다');
      expect(written).not.toContain('key-value');
    },
  );

  it('500 은 SERVER_UNAVAILABLE 그대로다', async () => {
    status = 500;
    reasonCode = 'SOMETHING_ELSE';

    const written = await runSessionStart('key-value');

    expect(written).toContain('Memento capture degraded: SERVER_UNAVAILABLE');
  });
});
