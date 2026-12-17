import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { runClaudeCodeHook } from '@memento/agent-integration';

import { runAgentHookCommand } from './agent-hook-command.js';

describe('hook 의 401 안내', () => {
  let server: Server;
  let configDir: string;

  beforeAll(async () => {
    server = createServer((_req, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ reason_code: 'AUTH_FAILED' }));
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

  it.each([
    ['', 'API key 를 보내지 않았습니다'],
    ['wrong-value', 'MEMENTO_API_TOKENS 에 없습니다'],
  ])('키 "%s" 에 맞는 안내를 stderr 에 적고 exit 0 이다', async (apiKey, hint) => {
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
    expect(written.join('')).toContain(hint);
    expect(written.join('')).not.toContain('wrong-value');
  });
});
