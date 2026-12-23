/**
 * 옛 방식 stdio 서버(index.ts, MEMENTO_MCP_ERA=legacy)도 부른 쪽 표시(`memento/caller`)를 읽는다 (#1937 spec 9.6).
 * 이 서버는 요청을 새 방식 서버와 다른 코드로 받아서, 띄워서 실제 요청을 보낸다. 서버는 빌드된 @memento/core 를 쓴다.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { initializeDatabase } from '@memento/core/infrastructure/database/sqlite/init.js';
import { buildAttachmentBlocks } from '@memento/core/domains/memory/attachment/attachment-body.js';

const STDIO_SERVER = resolve(import.meta.dirname, 'index.ts');
const TSX = createRequire(import.meta.url).resolve('tsx');
const MARK = '표식ZQA';
const SHA = 'a'.repeat(64);
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'memento-caller-stdio-'));
  mkdirSync(join(dir, 'home'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('훅 표시가 있으면 첨부 글을 빼고, 모델 표시면 그대로 준다', async () => {
  const dbPath = join(dir, 'memory.db');
  const { body } = buildAttachmentBlocks([
    { kind: 'image', sha256: SHA, sizeBytes: 10, relPath: 'a.jpg', converter: 'ocr:x', text: `노란 우산 ${MARK}` },
  ], 5000);
  const db = await initializeDatabase(dbPath);
  db.prepare(`INSERT INTO memory_item (id, type, content, origin_source) VALUES ('mem_photo', 'semantic', ?, ?)`).run(
    `노란 우산을 샀다\n\n${body}`,
    JSON.stringify({ tool: 'remember', attachments: [{ kind: 'image', sha256: SHA, path: 'a.jpg', size_bytes: 10 }] }),
  );
  db.close();
  const client = new Client({ name: 'some-bot', version: '1' }, { capabilities: {} });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['--import', TSX, STDIO_SERVER], cwd: dir, stderr: 'ignore',
    env: { PATH: process.env.PATH ?? '', HOME: join(dir, 'home'), DB_PATH: dbPath, EMBEDDING_PROVIDER: 'tfidf', MEMENTO_MCP_ERA: 'legacy' },
  }));
  const call = async (name: string, args: Record<string, unknown>, caller: string) =>
    JSON.stringify(await client.callTool({ name, arguments: args, _meta: { 'memento/caller': caller } }));
  try {
    const args = { query: '노란 우산', type: 'semantic' };
    expect(await call('recall', args, 'model')).toContain(MARK);
    const hooked = await call('recall', args, 'hook');
    expect(hooked).toContain('사진 있음');
    expect(hooked).not.toContain(MARK);
  } finally {
    await client.close();
  }
}, 180_000);
