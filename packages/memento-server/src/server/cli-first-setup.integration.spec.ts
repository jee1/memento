import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { execFile } from 'node:child_process';
import { readFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { readServerInfo } from './server-info.js';

/**
 * #1901: CLI 가이드의 첫 설정(secret, MCP env, sidecar, status, remember, recall)을 문서에 적힌 값으로 돌린다.
 * 하위 프로세스에 NODE_ENV 를 주지 않는다. test 면 설정 검증을 건너뛰어 사용자가 만나는 기동 실패가 보이지 않는다.
 */
const run = promisify(execFile);
const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
const secret = 'first-setup-test-secret-0123456789abcdef';

async function documentedServerEnv(guide: string): Promise<Record<string, string>> {
  const markdown = await readFile(resolve(guide), 'utf-8');
  const block = [...markdown.matchAll(/```json\n([\s\S]*?)```/g)]
    .map((match) => match[1]!)
    .find((text) => text.includes('MEMENTO_HTTP_SIDECAR'));
  if (!block) throw new Error(`no sidecar MCP config in ${guide}`);
  const env = JSON.parse(block.replaceAll('<secret>', secret)).mcpServers.memento.env;
  return env as Record<string, string>;
}

describe('CLI first setup as documented', () => {
  let home: string | undefined;
  let client: Client | undefined;

  afterEach(async () => {
    await client?.close();
    if (home) await rm(home, { recursive: true, force: true });
    client = undefined;
    home = undefined;
  });

  it.each(['docs/guides/ko/memento-cli-for-ai.md', 'docs/guides/en/memento-cli-for-ai.md'])(
    'status, remember and recall work with the config in %s',
    async (guide) => {
      home = await mkdtemp(join(tmpdir(), 'memento-first-setup-'));
      // USERPROFILE: Windows 의 os.homedir() 가 개발자의 실제 DB 를 가리키지 않게 한다.
      const base = { PATH: process.env.PATH ?? '', HOME: home, USERPROFILE: home };
      // 문서의 고정 포트는 이 컴퓨터에서 이미 쓰일 수 있다. 문서가 함께 안내하는 0(자동 선택)으로 띄운다.
      // minilm 모델 내려받기를 피하려고 tfidf 를 쓴다.
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: ['--import', tsx, resolve('packages/memento-server/src/server/index.ts')],
        cwd: home,
        stderr: 'pipe',
        env: { ...base, ...(await documentedServerEnv(guide)), MCP_SERVER_PORT: '0', EMBEDDING_PROVIDER: 'tfidf' },
      });
      let stderr = '';
      transport.stderr?.on('data', (chunk) => { stderr = (stderr + String(chunk)).slice(-4000); });
      client = new Client({ name: 'first-setup', version: '1.0.0' });
      await client.connect(transport);
      const configDir = join(home, '.memento');
      await vi.waitFor(async () => {
        expect(await readServerInfo(configDir), stderr).not.toBeNull();
      }, { timeout: 30_000, interval: 100 });

      const cli = async (...args: string[]): Promise<string> => (await run(
        process.execPath,
        ['--import', tsx, resolve('packages/memento-server/src/cli.ts'), ...args],
        { cwd: home, env: { ...base, MEMENTO_API_KEY: secret } },
      )).stdout;

      expect(await cli('status')).toContain('memento status: OK');
      await cli('remember', '--content', 'first setup zebra memory', '--type', 'episodic');
      expect(await cli('recall', '--query', 'zebra', '--type', 'episodic')).toContain('first setup zebra memory');
    },
    60_000,
  );
});

describe('CLI remember --attachments (#2150)', () => {
  let home: string | undefined;
  let client: Client | undefined;

  afterEach(async () => {
    await client?.close();
    if (home) await rm(home, { recursive: true, force: true });
    client = undefined;
    home = undefined;
  });

  it('stores the attachment and rejects an unknown option without saving', async () => {
    home = await mkdtemp(join(tmpdir(), 'memento-cli-attach-'));
    const base = { PATH: process.env.PATH ?? '', HOME: home, USERPROFILE: home };
    const inbox = join(home, 'inbox');
    await mkdir(inbox);
    await writeFile(join(inbox, 'a.png'), Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64',
    ));
    const guideEnv = await documentedServerEnv('docs/guides/ko/memento-cli-for-ai.md');
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', tsx, resolve('packages/memento-server/src/server/index.ts')],
      cwd: home,
      stderr: 'pipe',
      env: {
        ...base, ...guideEnv, MCP_SERVER_PORT: '0', EMBEDDING_PROVIDER: 'tfidf',
        MEMENTO_ATTACHMENTS_ENABLED: 'true', MEMENTO_ATTACHMENT_INBOX_DIR: inbox,
      },
    });
    let stderr = '';
    transport.stderr?.on('data', (chunk) => { stderr = (stderr + String(chunk)).slice(-4000); });
    client = new Client({ name: 'cli-attach', version: '1.0.0' });
    await client.connect(transport);
    const configDir = join(home, '.memento');
    await vi.waitFor(async () => {
      expect(await readServerInfo(configDir), stderr).not.toBeNull();
    }, { timeout: 30_000, interval: 100 });

    const cli = async (...args: string[]): Promise<string> => (await run(
      process.execPath,
      ['--import', tsx, resolve('packages/memento-server/src/cli.ts'), ...args],
      { cwd: home, env: { ...base, MEMENTO_API_KEY: secret } },
    )).stdout;

    await cli('remember', '--content', 'zebra picture memo', '--type', 'episodic', '--attachments', '[{"path":"a.png","description":"흰 점 하나, 파란 바탕"}]');
    const found = await cli('recall', '--query', 'zebra', '--type', 'episodic');
    expect(found).toContain('"attachments"');
    expect(found).toContain('a.png');

    const saved = JSON.parse(await cli('remember', '--content', 'yak before update', '--type', 'semantic')) as { memory_id: string };
    await cli('remember', '--memory-id', saved.memory_id, '--update-mode', 'replace', '--content', 'yak after update', '--type', 'semantic');
    const updated = await cli('recall', '--query', 'yak', '--type', 'semantic');
    expect(updated).toContain('yak after update');
    expect(updated).not.toContain('yak before update');

    // record 만 있어도 remember 는 유효하다 (도구 스키마와 동일)
    await cli(
      'remember',
      '--type', 'episodic',
      '--record', '{"decision":"d","rationale":"r","rejected":"x","failed":"","next_blocker":"n"}',
    );
    // 첨부 파일이 없으면 서버가 success:false 를 내보내고 CLI 는 exit 1 로 알린다
    await expect(
      cli('remember', '--content', 'c', '--type', 'episodic', '--attachments', '[{"path":"missing.png","description":"d"}]'),
    ).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining('"success":false') });
    // core/vault recall 은 --query 없이도 유효하다
    expect(await cli('recall', '--type', 'core', '--key', 'nothing')).not.toContain('requires --query');

    await expect(cli('remember', '--content', 'dropped option memo', '--type', 'episodic', '--nope', 'x'))
      .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('--nope') });
    await expect(cli('--tags', 'a', 'remember', '--content', 'leading option memo', '--type', 'episodic'))
      .rejects.toMatchObject({ code: 1 });
    expect(await cli('recall', '--query', 'option memo', '--type', 'episodic')).not.toContain('option memo"');
  }, 60_000);
});
