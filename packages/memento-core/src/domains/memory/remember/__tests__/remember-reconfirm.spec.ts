import { memoryContentHistoryDdl } from '../../../../infrastructure/database/sqlite/migration/migrations/072-memory-content-history.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { handleMemoryItem, type MemoryItemContext } from '../remember-tool-memory-item.js';
import type { RememberToolHost } from '../remember-tool-host.js';
import type { ToolContext } from '../../../../tools/types.js';
import * as configModule from '../../../../shared/config/index.js';
import * as vectorSearchModule from '../../../search/algorithms/vector-search-engine.js';
import type { RememberParams } from '../remember-tool-schema.js';

function initializeTestDatabase(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_item (
      id TEXT PRIMARY KEY,
      type TEXT CHECK (type IN ('working','episodic','semantic','procedural')) NOT NULL,
      content TEXT NOT NULL,
      importance REAL CHECK (importance >= 0 AND importance <= 1) DEFAULT 0.5,
      privacy_scope TEXT CHECK (privacy_scope IN ('private','team','public')) DEFAULT 'private',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      last_accessed TIMESTAMP,
      pinned BOOLEAN DEFAULT FALSE,
      tags TEXT,
      source TEXT,
      origin_source TEXT,
      task_goal TEXT,
      steps TEXT,
      reflection_notes TEXT,
      workflow_name TEXT,
      skill_name TEXT,
      trigger_conditions TEXT,
      recall_count INTEGER NOT NULL DEFAULT 0,
      last_accessed_at TIMESTAMP,
      consolidation_score REAL,
      g_value REAL,
      version INTEGER NULL,
      version_series_id TEXT NULL,
      owner_id TEXT NULL,
      process_id TEXT NULL,
      session_id TEXT NULL,
      num_times INTEGER NOT NULL DEFAULT 1,
      last_mentioned_at TIMESTAMP,
      source_session_id TEXT,
      confidence REAL,
      project_id TEXT NULL,
      work_record TEXT,
      is_deleted BOOLEAN DEFAULT FALSE NOT NULL,
      deleted_at TEXT,
      superseded_by TEXT
    );
  `);
}

function insertMemory(
  db: Database.Database,
  row: {
    id: string;
    type: string;
    content: string;
    owner_id?: string | null;
    project_id?: string | null;
    importance?: number;
    tags?: string;
    num_times?: number;
    workflow_name?: string;
    skill_name?: string;
    steps?: string;
  },
): void {
  db.prepare(`
    INSERT INTO memory_item (
      id, type, content, importance, owner_id, project_id, tags,
      workflow_name, skill_name, steps, recall_count, num_times
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
  `).run(
    row.id,
    row.type,
    row.content,
    row.importance ?? 0.5,
    row.owner_id ?? null,
    row.project_id ?? null,
    row.tags ?? null,
    row.workflow_name ?? null,
    row.skill_name ?? null,
    row.steps ?? null,
    row.num_times ?? 1,
  );
}

function createHost(): RememberToolHost {
  return {
    logInfo: vi.fn(),
    logWarning: vi.fn(),
    logError: vi.fn(),
    createSuccessResult: (data: unknown) => ({
      content: [{ type: 'text', text: JSON.stringify(data) }],
    }),
    createErrorResult: (error, message, data) => ({
      content: [{
        type: 'text',
        text: JSON.stringify({
          success: false,
          error: { code: error, message: message ?? error },
          ...(data ? { data } : {}),
        }),
      }],
      error,
      ...(message ? { message } : {}),
    }),
  };
}

function baseCtx(type: MemoryItemContext['type'], overrides: Partial<MemoryItemContext> = {}): MemoryItemContext {
  return {
    type,
    ownerId: 'owner-a',
    processId: null,
    sessionId: null,
    numTimes: 1,
    sourceSessionId: null,
    confidenceVal: null,
    origin_source: '{}',
    startTime: Date.now(),
    project_id_param: 'proj-a',
    last_mentioned_at_param: null,
    ...overrides,
  };
}


describe('remember 같은 글 다시 확인됨 (#1938)', () => {
  let db: Database.Database;
  let context: ToolContext;
  let host: RememberToolHost;

  beforeEach(() => {
    db = new Database(':memory:');
    initializeTestDatabase(db);
    db.exec(memoryContentHistoryDdl());

    const search = vi.fn().mockResolvedValue([]);
    vi.spyOn(vectorSearchModule, 'getVectorSearchEngine').mockReturnValue({
      initialize: vi.fn(),
      search,
    } as unknown as vectorSearchModule.VectorSearchEngine);
    vi.spyOn(configModule, 'mementoConfig', 'get').mockReturnValue({
      ...configModule.mementoConfig,
      rememberDedupMode: 'warn',
      rememberDedupThreshold: 0.85,
      rememberDedupLexicalFloor: 0.3,
      rememberMergeFactFloor: 1,
      rememberMergeWordFloor: 1,
    });
    context = {
      db,
      services: {
        embeddingService: { isAvailable: () => false } as ToolContext['services']['embeddingService'],
        vectorSearchEngine: { initialize: vi.fn(), search } as unknown as ToolContext['services']['vectorSearchEngine'],
      },
    };
    host = createHost();
  });

  afterEach(() => {
    db.close();
    vi.restoreAllMocks();
  });

  const CONTENT = '같은 글 다시 확인됨 시험용 본문입니다';

  async function save(
    overrides: Partial<RememberParams> = {},
    ctxOverrides: Partial<MemoryItemContext> = {},
  ) {
    const type = (overrides.type ?? 'semantic') as MemoryItemContext['type'];
    const params = {
      type,
      content: CONTENT,
      importance: 0.5,
      privacy_scope: 'private',
      ...overrides,
    } as RememberParams;
    const result = await handleMemoryItem(params, context, baseCtx(type, ctxOverrides), host);
    return JSON.parse(result.content[0].text);
  }

  const rowCount = (): number => (db.prepare('SELECT COUNT(*) AS n FROM memory_item').get() as { n: number }).n;
  const row = (id: string) => db.prepare('SELECT * FROM memory_item WHERE id = ?').get(id) as Record<string, any>;

  it('같은 글을 두 번 저장하면 행 하나, num_times 2, 첫 id 를 돌려주고 연관 칸이 없다', async () => {
    const first = await save();
    const second = await save();

    expect(rowCount()).toBe(1);
    expect(second.memory_id).toBe(first.memory_id);
    expect(second.reconfirmed).toMatchObject({ memory_id: first.memory_id, num_times: 2 });
    expect(Number.isNaN(Date.parse(second.reconfirmed.last_mentioned_at))).toBe(false);
    expect(second).not.toHaveProperty('related_memories');
    expect(second).not.toHaveProperty('similarity_warning');
    expect(row(first.memory_id).num_times).toBe(2);
  });

  it('세 번이면 num_times 3', async () => {
    await save();
    await save();
    const third = await save();
    expect(rowCount()).toBe(1);
    expect(third.reconfirmed.num_times).toBe(3);
  });

  it.each([
    ['owner', {}, { ownerId: 'owner-b' }],
    ['project', {}, { project_id_param: 'proj-b' }],
    ['privacy_scope', { privacy_scope: 'team' }, {}],
    ['type', { type: 'episodic' }, {}],
  ])('%s 하나만 달라도 새 행을 만든다', async (_name, params, ctx) => {
    const first = await save();
    const second = await save(params as Partial<RememberParams>, ctx as Partial<MemoryItemContext>);
    expect(rowCount()).toBe(2);
    expect(second.memory_id).not.toBe(first.memory_id);
    expect(second).not.toHaveProperty('reconfirmed');
  });

  it('project 가 null 인 기억은 null 과만 같다', async () => {
    await save({}, { project_id_param: null });
    const withProject = await save({}, { project_id_param: 'proj-a' });
    expect(rowCount()).toBe(2);
    expect(withProject).not.toHaveProperty('reconfirmed');
    const again = await save({}, { project_id_param: null });
    expect(again.reconfirmed.num_times).toBe(2);
  });

  it('지운 기억과 같은 글이면 새 행을 만든다', async () => {
    const first = await save();
    db.prepare('UPDATE memory_item SET is_deleted = 1 WHERE id = ?').run(first.memory_id);
    const second = await save();
    expect(second.memory_id).not.toBe(first.memory_id);
    expect(second).not.toHaveProperty('reconfirmed');
    expect(rowCount()).toBe(2);
  });

  it('살아 있는 대상으로 대체된 기억과 같은 글이면 새 행, 대상이 지워졌으면 다시 확인됨', async () => {
    const old = await save();
    const target = await save({ content: '대체한 새 값입니다 완전히 다른 글' });
    db.prepare('UPDATE memory_item SET superseded_by = ? WHERE id = ?').run(target.memory_id, old.memory_id);

    const revived = await save();
    expect(revived.memory_id).not.toBe(old.memory_id);
    expect(revived).not.toHaveProperty('reconfirmed');

    db.prepare('UPDATE memory_item SET is_deleted = 1 WHERE id = ?').run(target.memory_id);
    db.prepare('UPDATE memory_item SET is_deleted = 1 WHERE id = ?').run(revived.memory_id);
    const again = await save();
    expect(again.reconfirmed).toMatchObject({ memory_id: old.memory_id, num_times: 2 });
  });

  it('공백 하나 다른 글은 새 행을 만든다', async () => {
    await save();
    const second = await save({ content: `${CONTENT} ` });
    expect(rowCount()).toBe(2);
    expect(second).not.toHaveProperty('reconfirmed');
  });

  it('memory_id 로 명시한 갱신은 이 경로를 타지 않는다', async () => {
    const first = await save();
    const second = await save({ memory_id: first.memory_id, update_mode: 'replace' });
    expect(second.updated).toBe(true);
    expect(second).not.toHaveProperty('reconfirmed');
    expect(rowCount()).toBe(1);
    expect(row(first.memory_id).num_times).toBe(1);
  });

  it('procedural 은 이 경로를 타지 않는다', async () => {
    const first = await save({ type: 'procedural' });
    const second = await save({ type: 'procedural' });
    expect(second).not.toHaveProperty('reconfirmed');
    expect(second.memory_id).not.toBe(first.memory_id);
    expect(rowCount()).toBe(2);
  });

  it('working 은 이 경로를 타지 않는다(만료가 created_at 기준이라 다시 저장하면 새 행으로 수명을 잇는다)', async () => {
    const first = await save({ type: 'working' });
    const second = await save({ type: 'working' });
    expect(second).not.toHaveProperty('reconfirmed');
    expect(second.memory_id).not.toBe(first.memory_id);
    expect(rowCount()).toBe(2);
  });

  it('update_mode=incremental 이어도 본문이 같으면 이력 없이 다시 확인됨', async () => {
    const first = await save();
    const second = await save({ update_mode: 'incremental' });
    expect(second.reconfirmed.memory_id).toBe(first.memory_id);
    expect((db.prepare('SELECT COUNT(*) AS n FROM memory_content_history').get() as { n: number }).n).toBe(0);
  });

  it('태그는 합집합, 중요도는 높은 값이고 본문, created_at 은 그대로', async () => {
    const first = await save({ tags: ['a', 'b'], importance: 0.2 });
    const before = row(first.memory_id);
    await save({ tags: ['b', 'c'], importance: 0.9 });
    const after = row(first.memory_id);
    expect(JSON.parse(after.tags)).toEqual(['a', 'b', 'c']);
    expect(after.importance).toBe(0.9);
    expect(after.content).toBe(before.content);
    expect(after.created_at).toBe(before.created_at);
  });

  it('낮은 중요도로 다시 저장해도 기존 중요도를 내리지 않는다', async () => {
    const first = await save({ importance: 0.8 });
    await save({ importance: 0.3 });
    expect(row(first.memory_id).importance).toBe(0.8);
  });

  it('중요도를 안 보낸 재저장은 낮은 기존 중요도를 그대로 두고, 보낸 0.8 은 올린다', async () => {
    const first = await save({ importance: 0.3 });
    await save({}, { importanceGiven: false });
    expect(row(first.memory_id).importance).toBe(0.3);
    await save({ importance: 0.8 }, { importanceGiven: true });
    expect(row(first.memory_id).importance).toBe(0.8);
  });

  it('호출자가 준 num_times 만큼 더하고, last_mentioned_at 은 더 늦은 값을 남긴다', async () => {
    const first = await save({}, { numTimes: 2, last_mentioned_at_param: '2026-11-20T00:00:00.000Z' });
    await save({}, { numTimes: 3, last_mentioned_at_param: '2026-11-01T00:00:00.000Z' });
    expect(row(first.memory_id).num_times).toBe(5);
    expect(row(first.memory_id).last_mentioned_at).toBe('2026-11-20T00:00:00.000Z');
    const third = await save({}, { numTimes: 1, last_mentioned_at_param: '2026-11-25T00:00:00.000Z' });
    expect(third.reconfirmed.num_times).toBe(6);
    expect(row(first.memory_id).last_mentioned_at).toBe('2026-11-25T00:00:00.000Z');
  });

  it('JSON 배열이 아닌 옛 태그는 덮어쓰지 않는다', async () => {
    const first = await save({ tags: ['a'] });
    db.prepare('UPDATE memory_item SET tags = ? WHERE id = ?').run('a,b', first.memory_id);
    const second = await save({ tags: ['c'] });
    expect(second.reconfirmed.memory_id).toBe(first.memory_id);
    expect(row(first.memory_id).tags).toBe('a,b');
  });

  it('같은 글이 여러 행이면 가장 최근 행을 갱신한다', async () => {
    const insert = db.prepare(
      `INSERT INTO memory_item (id, type, content, owner_id, project_id, created_at) VALUES (?, 'semantic', ?, 'owner-a', 'proj-a', ?)`,
    );
    insert.run('mem_old', CONTENT, '2026-01-01T00:00:00.000Z');
    insert.run('mem_new', CONTENT, '2026-02-01T00:00:00.000Z');
    const result = await save();
    expect(result.reconfirmed.memory_id).toBe('mem_new');
    expect(row('mem_old').num_times).toBe(1);
  });
});
