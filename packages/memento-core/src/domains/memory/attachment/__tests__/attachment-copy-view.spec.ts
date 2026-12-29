/** 조회와 주입이 싣는 복사본 상태 (#1937 spec 10.7). 파일 DB, 실제 보관 폴더. 검색만 가짜다 */
import { chmodSync, mkdirSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sqliteRepositoryProvider } from '../../../../infrastructure/database/factories/sqlite-repository-provider.js';
import { mementoConfig } from '../../../../shared/config/index.js';
import { opensInboxFile } from '../../../../shared/utils/attachment-egress.js';
import { createTestMemory } from '../../../../test/helpers/test-database.js';
import type { ToolContext } from '../../../../tools/types.js';
import { MemoryEmbeddingService } from '../../../embedding/services/memory-embedding-service.js';
import { createHybridSearchEngine } from '../../../search/algorithms/hybrid-search-engine.js';
import { RecallTool } from '../../recall/recall-tool.js';
import { withAttachmentLocations } from '../../tools/attachment-locations.js';
import { MemoryInjectionPrompt } from '../../tools/memory-injection-prompt.js';
import { forget, rows, saveCopy, shaOf } from './store-test-kit.js';
import { createSandbox, type Sandbox } from './test-attachment-fs.js';
import { openFileDb } from './transcription-test-kit.js';

/** 멈추거나 읽지 못하는 보관 디스크 흉내: hang 은 복사본 확인이 기다리고, fail 은 행이 있는 첨부의 확인이 던진다 */
const disk = vi.hoisted(() => ({ hang: null as Promise<void> | null, fail: null as Error | null, lookups: 0 }));
vi.mock('../attachment-store.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../attachment-store.js')>();
  return {
    ...original,
    findStoredCopy: async (...args: Parameters<typeof original.findStoredCopy>) => {
      disk.lookups += 1;
      await disk.hang;
      if (disk.fail && args[1].length > 0) throw disk.fail;
      return original.findStoredCopy(...args);
    },
  };
});

const KEYS = ['attachmentsEnabled', 'attachmentInboxDir', 'attachmentInboxHostDir', 'attachmentStoreMaxBytes', 'attachmentStoreDir', 'dbPath', 'relatedMemoriesMax', 'autoSetAnchorDefault'] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, mementoConfig[k]]));

let sb: Sandbox;
let db: Database.Database;
let context: ToolContext;

beforeEach(async () => {
  Object.assign(disk, { hang: null, fail: null, lookups: 0 });
  sb = createSandbox();
  mkdirSync(path.join(sb.base, 'data'));
  const dbPath = path.join(sb.base, 'data', 'memory.db');
  db = await openFileDb(dbPath);
  Object.assign(mementoConfig, {
    attachmentsEnabled: true, attachmentInboxDir: sb.inbox, attachmentInboxHostDir: undefined, attachmentStoreMaxBytes: 1024 * 1024,
    attachmentStoreDir: undefined, dbPath, relatedMemoriesMax: 0, autoSetAnchorDefault: false,
  });
  const embeddingService = new MemoryEmbeddingService();
  context = {
    db,
    services: { repositories: sqliteRepositoryProvider, hybridSearchEngine: createHybridSearchEngine(sqliteRepositoryProvider, undefined, embeddingService), embeddingService },
  };
});
afterEach(() => {
  vi.restoreAllMocks();
  Object.assign(mementoConfig, saved);
  if (db.open) db.close();
  sb.cleanup();
});

type Entry = { path: string; bytes: string; stored?: boolean };
const setOrigin = (id: string, ...entries: Entry[]) =>
  db.prepare('UPDATE memory_item SET origin_source = ? WHERE id = ?').run(
    JSON.stringify({ attachments: entries.map(({ bytes, ...e }) => ({ kind: 'image', sha256: shaOf(bytes), size_bytes: Buffer.byteLength(bytes), converter: 'ocr:t', caller_description: false, ...e })) }),
    id,
  );

/** 복사본을 보관한 기억 하나. 받는 폴더의 원본은 없다 */
async function storedMemory(bytes = 'photo') {
  const copy = await saveCopy(db, bytes);
  setOrigin(copy.memoryId, { path: 'a.png', bytes, stored: true });
  return copy;
}

function mockSearch(...ids: string[]): void {
  vi.spyOn(context.services.hybridSearchEngine!, 'search').mockResolvedValue({
    items: ids.map((id, i) => ({ id, content: '그림 기억', type: 'episodic', importance: 0.8, created_at: new Date().toISOString(), finalScore: 0.9 - i * 0.01, owner_id: null })),
    total_count: ids.length,
    query_time: 1,
  } as never);
}

async function recall(id: string, ctx: Partial<ToolContext> = {}) {
  mockSearch(id);
  const result = await new RecallTool().handle({ query: '그림', type: 'episodic', include_metadata: true, limit: 3 } as never, { ...context, ...ctx });
  return JSON.parse((result.content[0] as { text: string }).text).items[0] as Record<string, any>;
}

async function inject(id: string, ctx: Partial<ToolContext> = {}): Promise<string> {
  mockSearch(id);
  const result = await new MemoryInjectionPrompt().handle({ query: '그림' } as never, { ...context, ...ctx });
  return JSON.parse((result.content?.[0] as { text: string }).text).message as string;
}

const STDIO = { localFiles: true };
const linkOf = (index = 0) => `/admin/attachments/${rows(db)[index]!.id}`;

describe.skipIf(process.platform === 'win32')('recall 의 copy 칸', () => {
  it('stdio 는 path, HTTP 는 download 를 싣고 HTTP 응답에는 보관 폴더의 경로가 없다', async () => {
    const { memoryId, file, root } = await storedMemory();

    expect((await recall(memoryId, STDIO)).attachments[0].copy).toEqual({ state: 'stored', path: file });
    const http = await recall(memoryId);
    expect(http.attachments[0].copy).toEqual({ state: 'stored', download: linkOf() });
    expect(JSON.stringify(http)).not.toContain(root);
  });

  it('실어 준 path 는 첨부 파일을 연 기록으로 알아본다', async () => {
    const { memoryId } = await storedMemory();
    const { path: shown } = (await recall(memoryId, STDIO)).attachments[0].copy;
    Object.assign(mementoConfig, { dbPath: '/elsewhere/memory.db', attachmentStoreDir: undefined });
    expect(opensInboxFile(JSON.stringify({ file_path: shown }))).toBe(true);
  });

  it.each([
    ['파일을 지우면', (file: string) => rmSync(file)],
    ['크기가 바뀌면', (file: string) => truncateSync(file, 2)],
    ['행이 없으면', () => db.prepare('DELETE FROM memory_attachment').run()],
  ])('%s missing 이고 자리를 싣지 않는다', async (_name, break_) => {
    const { memoryId, file } = await storedMemory();
    break_(file);
    expect((await recall(memoryId, STDIO)).attachments[0].copy).toEqual({ state: 'missing' });
    expect((await recall(memoryId)).attachments[0].copy).toEqual({ state: 'missing' });
  });

  it('하위 폴더만 다른 행이 둘이면 파일이 있는 행을 싣는다', async () => {
    const { memoryId, file } = await storedMemory();
    db.prepare(
      `INSERT INTO memory_attachment SELECT '11111111-1111-4111-8111-111111111111', memory_id, role, source_sha256, sha256, '${'f'.repeat(32)}', media_type, size_bytes, created_at FROM memory_attachment`,
    ).run();
    db.prepare('UPDATE memory_attachment SET rowid = rowid + 10 WHERE store_folder <> ?').run('f'.repeat(32));
    const here = rows(db).find((r) => r.store_folder !== 'f'.repeat(32))!;
    expect((await recall(memoryId, STDIO)).attachments[0].copy).toEqual({ state: 'stored', path: file });
    expect((await recall(memoryId)).attachments[0].copy).toEqual({ state: 'stored', download: `/admin/attachments/${here.id}` });
  });

  it('보관하지 않은 첨부는 not_stored, 파일이 있으면 기록과 상관없이 stored 다', async () => {
    const { memoryId } = await saveCopy(db, 'photo');
    setOrigin(memoryId, { path: 'a.png', bytes: 'photo' }, { path: 'b.png', bytes: 'other', stored: false }, { path: 'c.png', bytes: 'third' });
    expect((await recall(memoryId)).attachments.map((a: any) => a.copy.state)).toEqual(['stored', 'not_stored', 'not_stored']);
  });

  it('보관을 끈 뒤에도, 첨부 기능을 끈 뒤에도 보관했던 기억에는 싣는다', async () => {
    const { memoryId } = await storedMemory();
    mementoConfig.attachmentStoreMaxBytes = 0;
    expect((await recall(memoryId)).attachments[0]).toMatchObject({ state: 'missing', copy: { state: 'stored', download: linkOf() } });
    mementoConfig.attachmentsEnabled = false;
    const off = (await recall(memoryId)).attachments[0];
    expect(off).not.toHaveProperty('state');
    expect(off.copy).toEqual({ state: 'stored', download: linkOf() });
  });

  it('보관을 켠 적 없는 서버는 칸을 싣지 않고 복사본 행을 읽지 않는다', async () => {
    mementoConfig.attachmentStoreMaxBytes = 0;
    const id = createTestMemory(db, { content: '사진', type: 'episodic' });
    setOrigin(id, { path: 'a.png', bytes: 'photo' });
    writeFileSync(path.join(sb.inbox, 'a.png'), 'photo');
    const prepare = vi.spyOn(db, 'prepare');
    const item = await recall(id);
    expect(item.attachments).toEqual([{ index: 1, kind: 'image', path: 'a.png', host_path: path.join(sb.inbox, 'a.png'), sha256: shaOf('photo'), state: 'present' }]);
    expect(prepare.mock.calls.filter(([sql]) => sql.includes('memory_attachment'))).toEqual([]);
  });

  it('지운 기억의 행만 남은 복사본은 다른 기억의 위치로 쓰지 않는다', async () => {
    const { memoryId } = await storedMemory();
    forget(db, memoryId);
    const other = createTestMemory(db, { content: '같은 사진', type: 'episodic' });
    setOrigin(other, { path: 'a.png', bytes: 'photo', stored: true });
    expect((await recall(other)).attachments[0].copy).toEqual({ state: 'missing' });
  });

  it('보관 폴더가 멈추면 상한 안에 copy 만 빼고 답하고, 멈춘 동안 새 확인을 돌리지 않는다. 풀리면 다시 싣는다', async () => {
    const { memoryId } = await storedMemory();
    let release!: () => void;
    disk.hang = new Promise<void>((resolve) => { release = resolve; });
    disk.lookups = 0;
    const started = performance.now();
    const [entry] = (await recall(memoryId)).attachments;
    expect(entry).toMatchObject({ state: 'missing', host_path: path.join(sb.inbox, 'a.png') });
    expect(entry).not.toHaveProperty('copy');
    expect(await inject(memoryId)).toContain('1번 기억 첨부 1 (없음)');
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(disk.lookups).toBe(1);

    disk.hang = null;
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await recall(memoryId)).attachments[0].copy).toEqual({ state: 'stored', download: linkOf() });
  });

  it('파일을 읽지 못한 첨부는 missing 이 아니라 copy 칸이 없고, 다른 첨부의 상태는 그대로 싣는다', async () => {
    const { memoryId } = await storedMemory();
    setOrigin(memoryId, { path: 'a.png', bytes: 'photo', stored: true }, { path: 'b.png', bytes: 'other' });
    disk.fail = Object.assign(new Error('EIO: i/o error, lstat'), { code: 'EIO', syscall: 'lstat' });
    const [first, second] = (await recall(memoryId)).attachments;
    expect(first).toMatchObject({ state: 'missing' });
    expect(first).not.toHaveProperty('copy');
    expect(second.copy).toEqual({ state: 'not_stored' });
  });

  it.skipIf(process.getuid?.() === 0)('읽기 권한이 없는 복사본은 stored 도 missing 도 아니고 copy 칸이 없다. 권한이 돌아오면 다시 싣는다', async () => {
    const { memoryId, file } = await storedMemory();
    chmodSync(file, 0o000);
    for (const ctx of [STDIO, {}]) {
      const [entry] = (await recall(memoryId, ctx)).attachments;
      expect(entry).toMatchObject({ state: 'missing', host_path: path.join(sb.inbox, 'a.png') });
      expect(entry).not.toHaveProperty('copy');
    }
    chmodSync(file, 0o600);
    expect((await recall(memoryId, STDIO)).attachments[0].copy).toEqual({ state: 'stored', path: file });
  });

  it('본문을 읽지 못하거나 소유하지 않은 호출자에게는 싣지 않는다', async () => {
    const { memoryId, root } = await storedMemory();
    db.prepare("UPDATE memory_item SET owner_id = 'agent-other' WHERE id = ?").run(memoryId);
    for (const ctx of [{ canReadMemories: false }, { boundAgentId: 'agent-me' }]) {
      const text = JSON.stringify(await recall(memoryId, { ...STDIO, ...ctx }));
      expect(text).not.toContain('"copy"');
      expect(text).not.toContain(root);
    }
  });

  it('딸려 온 기억의 위치에는 싣지 않는다', async () => {
    const { memoryId } = await storedMemory();
    const [located] = await withAttachmentLocations({ ...context, ...STDIO }, [{ id: memoryId }], (item) => item.id);
    expect(located!.attachments![0]).toMatchObject({ state: 'missing' });
    expect(located!.attachments![0]).not.toHaveProperty('copy');
  });
});

describe.skipIf(process.platform === 'win32')('주입 줄의 복사본', () => {
  it('원본이 있으면 전과 같고, 없으면 복사본의 자리를 적는다', async () => {
    const { memoryId, file } = await storedMemory();
    const original = path.join(sb.inbox, 'a.png');
    writeFileSync(original, 'photo');
    expect(await inject(memoryId, STDIO)).toContain(`1번 기억 첨부 1 (있음): "${original}"`);

    rmSync(original);
    expect(await inject(memoryId, STDIO)).toContain(`1번 기억 첨부 1 (복사본 있음): "${file}"`);
    const http = await inject(memoryId);
    expect(http).toContain(`1번 기억 첨부 1 (복사본 있음): "${linkOf()}"`);
    expect(http).not.toContain(path.dirname(file));

    rmSync(file);
    expect(await inject(memoryId, STDIO)).toContain(`1번 기억 첨부 1 (없음): "${original}"`);
  });

  it('원본이 바뀌었으면 복사본의 자리를 적는다', async () => {
    const { memoryId } = await storedMemory();
    writeFileSync(path.join(sb.inbox, 'a.png'), 'changed photo');
    expect(await inject(memoryId)).toContain(`1번 기억 첨부 1 (복사본 있음): "${linkOf()}"`);
  });

  it('첨부 기능을 꺼 원본의 상태를 모르면 복사본이 있어도 원본의 자리를 그대로 적는다', async () => {
    const { memoryId } = await storedMemory();
    const original = path.join(sb.inbox, 'a.png');
    writeFileSync(original, 'photo');
    mementoConfig.attachmentsEnabled = false;
    for (const ctx of [STDIO, {}]) {
      const text = await inject(memoryId, ctx);
      expect(text).toContain(`1번 기억 첨부 1: "${original}"`);
      expect(text).not.toContain('복사본 있음');
    }
  });
});
