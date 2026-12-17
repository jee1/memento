import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { runClaudeCodeHook } from '@memento/agent-integration';

import { runAgentHookCommand } from './agent-hook-command.js';
import { runCursorHookCommand } from './cursor-hook.js';

describe('hook 의 인증 거절 안내', () => {
  let status = 401;
  let reasonCode = 'AUTH_FAILED';
  let foreign = false;
  let server: Server;
  let configDir: string;

  beforeAll(async () => {
    server = createServer((_req, res) => {
      if (foreign) {
        res.writeHead(status, { 'Content-Type': 'text/html' });
        res.end('<html>denied</html>');
        return;
      }
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(status === 200
        ? { error: { code: -32003, message: 'denied' } }
        : { reason_code: reasonCode }));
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
    if (server.listening) await new Promise((done) => server.close(done));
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
      expect(written).toContain('MEMENTO_PROJECT_ID');
      expect(written).not.toContain('key-value');
    },
  );

  it('500 은 SERVER_UNAVAILABLE 그대로다', async () => {
    status = 500;
    reasonCode = 'SOMETHING_ELSE';

    const written = await runSessionStart('key-value');

    expect(written).toContain('Memento capture degraded: SERVER_UNAVAILABLE');
  });

  it.each([
    ['claude-code', 403],
    ['claude-code', 200],
    ['cursor', 403],
    ['cursor', 200],
  ] as const)('%s 지침 recall 이 거절되면(HTTP %i) 권한 안내를 낸다', async (host, httpStatus) => {
    status = httpStatus;
    reasonCode = 'FORBIDDEN';
    vi.stubEnv('MEMENTO_CONFIG_DIR', configDir);
    vi.stubEnv('MEMENTO_API_KEY', 'key-value');
    vi.stubEnv('MEMENTO_DIRECTIVES', '1');
    vi.stubEnv('MEMENTO_DIRECTIVES_CASES_DIR', '');
    vi.stubEnv('MEMENTO_DIRECTIVES_LOG_DIR', join(configDir, 'log'));
    const written: string[] = [];
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    const input = Readable.from([JSON.stringify({
      hook_event_name: host === 'cursor' ? 'beforeSubmitPrompt' : 'UserPromptSubmit',
      session_id: 's1', conversation_id: 'c1', cwd: configDir,
      prompt: '운영 서버에 새 버전을 배포하기 전에 확인할 절차를 알려 줘',
    })]);
    try {
      await (host === 'cursor' ? runCursorHookCommand(input) : runAgentHookCommand(runClaudeCodeHook, input));
    } finally {
      stderr.mockRestore();
    }

    // Claude Code 의 403 은 이벤트 전송도 거절돼 이벤트 쪽 안내가 남는다
    expect(written.join('')).toContain(host === 'claude-code' && httpStatus === 403 ? 'MEMENTO_PROJECT_ID' : 'tools:read');
    expect(written.join('')).not.toContain('key-value');
  });

  it.each([401, 403])('다른 프로그램의 %i 은 SERVER_UNAVAILABLE 로 적고 port 를 확인하라고 한다', async (httpStatus) => {
    status = httpStatus;
    foreign = true;

    const written = await runSessionStart('key-value').finally(() => { foreign = false; });

    expect(written).toContain('Memento capture degraded: SERVER_UNAVAILABLE');
    expect(written).toContain('server.json 의 port');
    expect(written).not.toContain('토큰');
  });

  it.each(['claude-code', 'cursor'] as const)('%s 지침 recall 도 다른 프로그램의 403 에는 port 안내를 낸다', async (host) => {
    status = 403;
    foreign = true;
    vi.stubEnv('MEMENTO_CONFIG_DIR', configDir);
    vi.stubEnv('MEMENTO_API_KEY', 'key-value');
    vi.stubEnv('MEMENTO_DIRECTIVES', '1');
    vi.stubEnv('MEMENTO_DIRECTIVES_CASES_DIR', '');
    vi.stubEnv('MEMENTO_DIRECTIVES_LOG_DIR', join(configDir, 'log'));
    const written: string[] = [];
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    const input = Readable.from([JSON.stringify({
      hook_event_name: host === 'cursor' ? 'beforeSubmitPrompt' : 'UserPromptSubmit',
      session_id: 's1', conversation_id: 'c1', cwd: configDir,
      prompt: '운영 서버에 새 버전을 배포하기 전에 확인할 절차를 알려 줘',
    })]);
    try {
      await (host === 'cursor' ? runCursorHookCommand(input) : runAgentHookCommand(runClaudeCodeHook, input));
    } finally {
      stderr.mockRestore();
      foreign = false;
    }

    expect(written.join('')).toContain('server.json 의 port');
    expect(written.join('')).not.toContain('토큰');
  });

  it('연결에 실패하면 SERVER_UNAVAILABLE 그대로다', async () => {
    await new Promise((done) => server.close(done));

    const written = await runSessionStart('key-value');

    expect(written).toContain('Memento capture degraded: SERVER_UNAVAILABLE');
  });
});
