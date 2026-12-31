import { memoryContentHistoryDdl } from '../../../../infrastructure/database/sqlite/migration/migrations/072-memory-content-history.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { DatabaseUtils } from '../../../../shared/utils/database.js';
import { handleMemoryItem, type MemoryItemContext } from '../remember-tool-memory-item.js';
import type { RememberToolHost } from '../remember-tool-host.js';
import type { ToolContext } from '../../../../tools/types.js';
import * as configModule from '../../../../shared/config/index.js';
import * as vectorSearchModule from '../../../search/algorithms/vector-search-engine.js';
import {
  buildRelatedMemories,
  findNearDuplicateCandidates,
  lexicalOverlap,
} from '../remember-tool-near-duplicate.js';
import { RELATED_MEMORIES_NOTE } from '../../related/related-memories.js';
import type { RememberParams } from '../remember-tool-schema.js';

const OVERLAPPING_BASE = '프로젝트 memento near-dup 어휘 겹침 테스트 공통 문장 본문';
const OVERLAPPING_VARIANT = `${OVERLAPPING_BASE} 추가 업데이트 내용`;
const TEMPLATE_A = '## 작업 보고\n저장소 memento 이슈 997 phase1 구현 완료 보고서\n결론: 어휘 가드 적용';
const TEMPLATE_B = '## 작업 보고\n저장소 memento 이슈 998 phase2 구현 완료 보고서\n결론: 임베딩 청킹 적용';
const UNRELATED_A = '양자역학 입자 가속기 실험 결과 요약 보고서';
const UNRELATED_B = '고전 음악 바흐 곡별 해석과 연주 스타일 비교';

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

describe('lexicalOverlap (#997)', () => {
  it('counts the NFD and NFC forms of the same text as identical (#2026)', () => {
    expect(lexicalOverlap('사과나무 정원 물주기', '사과나무 정원 물주기'.normalize('NFD'))).toBe(1);
    expect(lexicalOverlap('crème brûlée', 'crème brûlée'.normalize('NFD'))).toBe(1);
  });

  it('returns 1 for identical strings', () => {
    expect(lexicalOverlap('alpha beta gamma', 'alpha beta gamma')).toBe(1);
  });

  it('returns near 0 for unrelated strings', () => {
    const overlap = lexicalOverlap(UNRELATED_A, UNRELATED_B);
    expect(overlap).toBeLessThan(0.15);
  });

  it('returns 0 when either input is shorter than 3 characters', () => {
    expect(lexicalOverlap('ab', 'abcdef')).toBe(0);
    expect(lexicalOverlap('abcdef', 'xy')).toBe(0);
    expect(lexicalOverlap('a', 'b')).toBe(0);
  });
});

describe('remember near-duplicate write path (#730, #997)', () => {
  let db: Database.Database;
  let context: ToolContext;
  let host: RememberToolHost;
  let searchMock: ReturnType<typeof vi.fn>;
  let configSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    db = new Database(':memory:');
    initializeTestDatabase(db);
    db.exec(memoryContentHistoryDdl());

    searchMock = vi.fn().mockResolvedValue([]);
    vi.spyOn(vectorSearchModule, 'getVectorSearchEngine').mockReturnValue({
      initialize: vi.fn(),
      search: searchMock,
    } as unknown as vectorSearchModule.VectorSearchEngine);

    configSpy = vi.spyOn(configModule, 'mementoConfig', 'get').mockReturnValue({
      ...configModule.mementoConfig,
      rememberDedupMode: 'warn',
      rememberDedupThreshold: 0.85,
      rememberDedupLexicalFloor: 0.3,
      rememberMergeFactFloor: 1,
      rememberMergeWordFloor: 1,
    });

    const unifiedEmbedding = {
      generateEmbedding: vi.fn().mockResolvedValue({ embedding: [0.1, 0.2, 0.3] }),
      getCurrentProviderName: vi.fn().mockReturnValue('mock'),
    };

    context = {
      db,
      services: {
        embeddingService: {
          isAvailable: () => true,
          getUnifiedEmbeddingService: () => unifiedEmbedding,
        } as ToolContext['services']['embeddingService'],
        vectorSearchEngine: {
          initialize: vi.fn(),
          search: searchMock,
        } as unknown as ToolContext['services']['vectorSearchEngine'],
      },
    };

    host = createHost();
  });

  afterEach(() => {
    db.close();
    vi.restoreAllMocks();
  });

  function parsePayload(result: Awaited<ReturnType<typeof handleMemoryItem>>) {
    return JSON.parse(result.content[0].text);
  }

  it('reports embedding work as pending when the remember response is returned', async () => {
    vi.spyOn(context.services.embeddingService!, 'isAvailable').mockReturnValue(false);

    const result = await handleMemoryItem(
      { type: 'semantic', content: 'embedding pending response' },
      context,
      baseCtx('semantic'),
      host,
    );
    const data = parsePayload(result);

    expect(data.embedding_pending).toBe(true);
    expect(data).not.toHaveProperty('embedding_created');
  });

  it('warns on near-duplicate content in same scope', async () => {
    insertMemory(db, {
      id: 'mem_existing',
      type: 'semantic',
      content: OVERLAPPING_BASE,
      owner_id: 'owner-a',
      project_id: 'proj-a',
    });

    searchMock.mockResolvedValue([
      {
        memory_id: 'mem_existing',
        similarity: 0.92,
        content: OVERLAPPING_BASE,
        type: 'semantic',
        owner_id: 'owner-a',
        project_id: 'proj-a',
      },
    ]);

    const params: RememberParams = {
      type: 'semantic',
      content: OVERLAPPING_VARIANT,
    };

    const result = await handleMemoryItem(params, context, baseCtx('semantic'), host);
    const data = parsePayload(result);

    expect(searchMock).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({
        owner_id: 'owner-a',
        project_id: 'proj-a',
        threshold: 0.85,
        types: ['semantic'],
      }),
      'mock',
    );

    expect(data.memory_id).not.toBe('mem_existing');
    expect(data.similarity_warning).toMatchObject({
      count: 1,
      similar_ids: ['mem_existing'],
      action: 'warned',
      suggestion: 'incremental',
    });
    expect(data.similarity_warning.candidates[0]).toMatchObject({
      id: 'mem_existing',
      similarity: 0.92,
    });
    expect(data.similarity_warning.candidates[0].lexical_overlap).toBeGreaterThanOrEqual(0.7);

    const count = DatabaseUtils.get(db, 'SELECT COUNT(*) AS c FROM memory_item', []) as { c: number };
    expect(count.c).toBe(2);
  });

  it('removes high-vector low-lexical hits from candidates', async () => {
    insertMemory(db, {
      id: 'mem_unrelated',
      type: 'semantic',
      content: UNRELATED_A,
      owner_id: 'owner-a',
      project_id: 'proj-a',
    });

    searchMock.mockResolvedValue([
      {
        memory_id: 'mem_unrelated',
        similarity: 0.92,
        content: UNRELATED_A,
        type: 'semantic',
        owner_id: 'owner-a',
        project_id: 'proj-a',
      },
    ]);

    const result = await handleMemoryItem(
      { type: 'semantic', content: UNRELATED_B },
      context,
      baseCtx('semantic'),
      host,
    );
    const data = parsePayload(result);

    expect(lexicalOverlap(UNRELATED_A, UNRELATED_B)).toBeLessThan(0.15);
    expect(data.similarity_warning).toBeUndefined();
  });

  it('incremental with low lexical overlap inserts new row and omits suggestion', async () => {
    insertMemory(db, {
      id: 'mem_template',
      type: 'semantic',
      content: TEMPLATE_A,
      owner_id: 'owner-a',
      project_id: 'proj-a',
    });

    searchMock.mockResolvedValue([
      {
        memory_id: 'mem_template',
        similarity: 0.92,
        content: TEMPLATE_A,
        type: 'semantic',
        owner_id: 'owner-a',
        project_id: 'proj-a',
      },
    ]);

    const overlap = lexicalOverlap(TEMPLATE_A, TEMPLATE_B);
    expect(overlap).toBeGreaterThan(0.3);
    expect(overlap).toBeLessThan(0.7);

    const result = await handleMemoryItem(
      {
        type: 'semantic',
        content: TEMPLATE_B,
        update_mode: 'incremental',
      },
      context,
      baseCtx('semantic'),
      host,
    );
    const data = parsePayload(result);

    expect(data.memory_id).not.toBe('mem_template');
    expect(data.similarity_warning).toMatchObject({
      action: 'warned',
      count: 1,
    });
    expect(data.similarity_warning.suggestion).toBeUndefined();
    expect(data.similarity_warning.candidates[0].lexical_overlap).toBeLessThan(0.7);

    const count = DatabaseUtils.get(db, 'SELECT COUNT(*) AS c FROM memory_item', []) as { c: number };
    expect(count.c).toBe(2);
  });

  it('does not warn on dissimilar content', async () => {
    searchMock.mockResolvedValue([
      { memory_id: 'mem_other', similarity: 0.4, content: 'unrelated', type: 'semantic', owner_id: 'owner-a', project_id: 'proj-a' },
    ]);

    const result = await handleMemoryItem(
      { type: 'semantic', content: 'totally different topic' },
      context,
      baseCtx('semantic'),
      host,
    );
    const data = parsePayload(result);
    expect(data.similarity_warning).toBeUndefined();
  });

  it('isolates by project_id', async () => {
    insertMemory(db, {
      id: 'mem_other_project',
      type: 'semantic',
      content: OVERLAPPING_BASE,
      owner_id: 'owner-a',
      project_id: 'proj-b',
    });

    searchMock.mockResolvedValue([
      {
        memory_id: 'mem_other_project',
        similarity: 0.95,
        content: OVERLAPPING_BASE,
        type: 'semantic',
        owner_id: 'owner-a',
        project_id: 'proj-b',
      },
    ]);

    const result = await handleMemoryItem(
      { type: 'semantic', content: OVERLAPPING_VARIANT },
      context,
      baseCtx('semantic', { project_id_param: 'proj-a' }),
      host,
    );
    const data = parsePayload(result);
    expect(data.similarity_warning).toBeUndefined();
  });

  it('isolates by owner_id', async () => {
    insertMemory(db, {
      id: 'mem_other_owner',
      type: 'semantic',
      content: OVERLAPPING_BASE,
      owner_id: 'owner-b',
      project_id: 'proj-a',
    });

    searchMock.mockResolvedValue([
      {
        memory_id: 'mem_other_owner',
        similarity: 0.95,
        content: OVERLAPPING_BASE,
        type: 'semantic',
        owner_id: 'owner-b',
        project_id: 'proj-a',
      },
    ]);

    const result = await handleMemoryItem(
      { type: 'semantic', content: OVERLAPPING_VARIANT },
      context,
      baseCtx('semantic', { ownerId: 'owner-a' }),
      host,
    );
    const data = parsePayload(result);
    expect(data.similarity_warning).toBeUndefined();
  });

  it('warns for working type', async () => {
    insertMemory(db, {
      id: 'mem_working',
      type: 'working',
      content: OVERLAPPING_BASE,
      owner_id: 'owner-a',
      project_id: 'proj-a',
    });

    searchMock.mockResolvedValue([
      { memory_id: 'mem_working', similarity: 0.88, content: OVERLAPPING_BASE, type: 'working', owner_id: 'owner-a', project_id: 'proj-a' },
    ]);

    const result = await handleMemoryItem(
      { type: 'working', content: OVERLAPPING_VARIANT },
      context,
      baseCtx('working'),
      host,
    );
    const data = parsePayload(result);
    expect(data.similarity_warning?.action).toBe('warned');
  });

  it('fail-open when vector search throws', async () => {
    searchMock.mockRejectedValue(new Error('vec down'));

    const result = await handleMemoryItem(
      { type: 'semantic', content: 'content during outage' },
      context,
      baseCtx('semantic'),
      host,
    );
    const data = parsePayload(result);
    expect(data.memory_id).toBeDefined();
    expect(data.similarity_warning).toBeUndefined();
    expect(host.logWarning).toHaveBeenCalled();
  });

  it('suppresses warn when threshold is high', async () => {
    configSpy.mockReturnValue({
      ...configModule.mementoConfig,
      rememberDedupMode: 'warn',
      rememberDedupThreshold: 0.99,
      rememberDedupLexicalFloor: 0.3,
      rememberMergeFactFloor: 1,
      rememberMergeWordFloor: 1,
    });

    insertMemory(db, {
      id: 'mem_low_sim',
      type: 'semantic',
      content: OVERLAPPING_BASE,
      owner_id: 'owner-a',
      project_id: 'proj-a',
    });

    searchMock.mockResolvedValue([
      { memory_id: 'mem_low_sim', similarity: 0.9, content: OVERLAPPING_BASE, type: 'semantic', owner_id: 'owner-a', project_id: 'proj-a' },
    ]);

    const result = await handleMemoryItem(
      { type: 'semantic', content: OVERLAPPING_VARIANT },
      context,
      baseCtx('semantic'),
      host,
    );
    const data = parsePayload(result);
    expect(data.similarity_warning).toBeUndefined();
  });

  it('strict mode rejects insert and returns candidates', async () => {
    configSpy.mockReturnValue({
      ...configModule.mementoConfig,
      rememberDedupMode: 'strict',
      rememberDedupThreshold: 0.85,
      rememberDedupLexicalFloor: 0.3,
      rememberMergeFactFloor: 1,
      rememberMergeWordFloor: 1,
    });

    insertMemory(db, {
      id: 'mem_strict',
      type: 'semantic',
      content: OVERLAPPING_BASE,
      owner_id: 'owner-a',
      project_id: 'proj-a',
    });

    searchMock.mockResolvedValue([
      { memory_id: 'mem_strict', similarity: 0.91, content: OVERLAPPING_BASE, type: 'semantic', owner_id: 'owner-a', project_id: 'proj-a' },
    ]);

    const before = DatabaseUtils.get(db, 'SELECT COUNT(*) AS c FROM memory_item', []) as { c: number };

    const result = await handleMemoryItem(
      { type: 'semantic', content: OVERLAPPING_VARIANT },
      context,
      baseCtx('semantic'),
      host,
    );

    expect(result.error).toBe('NEAR_DUPLICATE');
    const payload = parsePayload(result);
    expect(payload.success).toBe(false);
    expect(payload.data.similarity_warning.action).toBe('rejected');
    expect(payload.data.similarity_warning.candidates[0].id).toBe('mem_strict');

    const after = DatabaseUtils.get(db, 'SELECT COUNT(*) AS c FROM memory_item', []) as { c: number };
    expect(after.c).toBe(before.c);
  });

  it('off mode skips search and warning', async () => {
    configSpy.mockReturnValue({
      ...configModule.mementoConfig,
      rememberDedupMode: 'off',
      rememberDedupThreshold: 0.85,
      rememberDedupLexicalFloor: 0.3,
      rememberMergeFactFloor: 1,
      rememberMergeWordFloor: 1,
    });

    insertMemory(db, {
      id: 'mem_off',
      type: 'semantic',
      content: OVERLAPPING_BASE,
      owner_id: 'owner-a',
      project_id: 'proj-a',
    });

    const result = await handleMemoryItem(
      { type: 'semantic', content: OVERLAPPING_BASE },
      context,
      baseCtx('semantic'),
      host,
    );
    const data = parsePayload(result);
    expect(searchMock).not.toHaveBeenCalled();
    expect(data.similarity_warning).toBeUndefined();
  });

  it('incremental merges into top candidate without new row', async () => {
    insertMemory(db, {
      id: 'mem_merge',
      type: 'semantic',
      content: OVERLAPPING_BASE,
      owner_id: 'owner-a',
      project_id: 'proj-a',
      importance: 0.4,
      tags: '["a"]',
      num_times: 2,
    });

    searchMock.mockResolvedValue([
      { memory_id: 'mem_merge', similarity: 0.93, content: OVERLAPPING_BASE, type: 'semantic', owner_id: 'owner-a', project_id: 'proj-a' },
    ]);

    const result = await handleMemoryItem(
      {
        type: 'semantic',
        content: OVERLAPPING_VARIANT,
        importance: 0.7,
        tags: ['b'],
        update_mode: 'incremental',
      },
      context,
      baseCtx('semantic'),
      host,
    );
    const data = parsePayload(result);

    expect(data.memory_id).toBe('mem_merge');
    expect(data.similarity_warning?.action).toBe('merged');
    expect(data.similarity_warning?.suggestion).toBe('incremental');
    expect(data.similarity_warning?.candidates[0].lexical_overlap).toBeGreaterThanOrEqual(0.7);

    const row = DatabaseUtils.get(db, 'SELECT * FROM memory_item WHERE id = ?', ['mem_merge']) as Record<string, unknown>;
    expect(row.content).toBe(OVERLAPPING_VARIANT);
    expect(row.importance).toBe(0.7);
    expect(JSON.parse(row.tags as string)).toEqual(expect.arrayContaining(['a', 'b']));
    expect(row.num_times).toBe(3);

    const count = DatabaseUtils.get(db, 'SELECT COUNT(*) AS c FROM memory_item', []) as { c: number };
    expect(count.c).toBe(1);
  });

  it('자동 병합에서 importance 를 안 보냈으면 기존 중요도를 그대로 두고, 보냈으면 최댓값을 쓴다', async () => {
    insertMemory(db, {
      id: 'mem_merge_imp', type: 'semantic', content: OVERLAPPING_BASE, owner_id: 'owner-a', project_id: 'proj-a', importance: 0.3,
    });
    searchMock.mockResolvedValue([
      { memory_id: 'mem_merge_imp', similarity: 0.93, content: OVERLAPPING_BASE, type: 'semantic', owner_id: 'owner-a', project_id: 'proj-a' },
    ]);
    const imp = () => (DatabaseUtils.get(db, 'SELECT importance FROM memory_item WHERE id = ?', ['mem_merge_imp']) as { importance: number }).importance;

    await handleMemoryItem(
      { type: 'semantic', content: OVERLAPPING_VARIANT, importance: 0.5, update_mode: 'incremental' },
      context, { ...baseCtx('semantic'), importanceGiven: false }, host,
    );
    expect(imp()).toBe(0.3);

    searchMock.mockResolvedValue([
      { memory_id: 'mem_merge_imp', similarity: 0.93, content: OVERLAPPING_VARIANT, type: 'semantic', owner_id: 'owner-a', project_id: 'proj-a' },
    ]);
    await handleMemoryItem(
      { type: 'semantic', content: OVERLAPPING_VARIANT + ' 추가', importance: 0.8, update_mode: 'incremental' },
      context, { ...baseCtx('semantic'), importanceGiven: true }, host,
    );
    expect(imp()).toBe(0.8);
  });

  describe('fact-based merge judge (#1923)', () => {
    const OLD_TEXT = '검색 랭킹 지침: recency scale 은 0.30 으로 둔다. 근거는 1175 운영 5건 통과';
    const NEW_TEXT = `${OLD_TEXT}, 야간 4건도 통과`;
    const OTHER_TEXT = '검색 랭킹 지침: recency scale 은 0.20 으로 둔다. 근거는 1180 운영 3건 통과';

    const hit = (id: string, similarity: number) => ({
      memory_id: id, similarity, type: 'semantic', owner_id: 'owner-a', project_id: 'proj-a',
    });

    function seedPair(): void {
      insertMemory(db, { id: 'mem_top', type: 'semantic', content: OTHER_TEXT, owner_id: 'owner-a', project_id: 'proj-a' });
      insertMemory(db, {
        id: 'mem_old', type: 'semantic', content: OLD_TEXT, owner_id: 'owner-a', project_id: 'proj-a',
        importance: 0.4, tags: '["a"]', num_times: 2,
      });
      searchMock.mockResolvedValue([hit('mem_top', 0.95), hit('mem_old', 0.9)]);
    }

    const save = async (update_mode?: 'incremental') => parsePayload(await handleMemoryItem(
      { type: 'semantic', content: NEW_TEXT, ...(update_mode ? { update_mode } : {}) },
      context,
      baseCtx('semantic'),
      host,
    ));

    const saveOver = async (oldText: string, newText: string) => {
      insertMemory(db, { id: 'mem_old', type: 'semantic', content: oldText, owner_id: 'owner-a', project_id: 'proj-a' });
      searchMock.mockResolvedValue([hit('mem_old', 0.95)]);
      const data = parsePayload(await handleMemoryItem(
        { type: 'semantic', content: newText, update_mode: 'incremental' }, context, baseCtx('semantic'), host,
      ));
      const kept = DatabaseUtils.get(db, 'SELECT content FROM memory_item WHERE id = ?', ['mem_old']) as { content: string };
      const history = DatabaseUtils.all(db, 'SELECT content FROM memory_content_history', []) as Array<{ content: string }>;
      return { data, kept: kept.content, history: history.map((r) => r.content) };
    };

    it.each([
      ['ja', '本番の設定: 分割数 12、同時数 40 で運用する', '本番の設定: 分割数 40、同時数 12 で運用する'],
      ['zh', '生产环境设置: 分区 12，并发 40，重启后生效', '生产环境设置: 分区 40，并发 12，重启后生效'],
      ['ru', 'настройка очереди: раздел 12 потоки 40 в проде', 'настройка очереди: раздел 40 потоки 12 в проде'],
      ['hi', 'कतार की सेटिंग: विभाजन 12 धागे 40 पर चलाएं', 'कतार की सेटिंग: विभाजन 40 धागे 12 पर चलाएं'],
      ['th', 'ตั้งค่าคิว: พาร์ติชัน 12 เธรด 40 ใช้งานจริง', 'ตั้งค่าคิว: พาร์ติชัน 40 เธรด 12 ใช้งานจริง'],
    ])('수와 항목 이름의 짝이 바뀐 %s 글은 옛 기억을 덮지 않는다 (#2168)', async (_, oldText, newText) => {
      const { data, kept, history } = await saveOver(oldText, newText);

      expect(data.memory_id).not.toBe('mem_old');
      expect(kept).toBe(oldText);
      expect(history).toEqual([]);
    });

    it.each([
      ['ja', '本番の設定は分割数は12、同時数は40で運用する', '。再起動後に反映する'],
      ['zh', '生产环境的分区数量是12，并发数量是40', '，重启后生效'],
      ['ru', 'настройка очереди: раздел 12 потоки 40', ', действует после перезапуска'],
      ['hi', 'कतार की सेटिंग: विभाजन 12 धागे 40', ', पुनः आरंभ के बाद लागू'],
      ['th', 'ตั้งค่าคิว: พาร์ติชัน 12 เธรด 40', ' มีผลหลังรีสตาร์ท'],
    ])('같은 사실에 말을 더한 %s 글은 병합하고 옛 글을 이력에 남긴다 (#2168)', async (_, oldText, added) => {
      const { data, kept, history } = await saveOver(oldText, oldText + added);

      expect(data.memory_id).toBe('mem_old');
      expect(kept).toBe(oldText + added);
      expect(history).toEqual([oldText]);
    });

    it('merges into the first candidate that passes the judge, not the vector top-1', async () => {
      seedPair();
      const data = await save('incremental');

      expect(data.memory_id).toBe('mem_old');
      expect(data.similarity_warning.action).toBe('merged');
      expect(data.similarity_warning.suggestion).toBe('incremental');
      const top = DatabaseUtils.get(db, 'SELECT content FROM memory_item WHERE id = ?', ['mem_top']) as { content: string };
      const merged = DatabaseUtils.get(db, 'SELECT content FROM memory_item WHERE id = ?', ['mem_old']) as { content: string };
      expect(top.content).toBe(OTHER_TEXT);
      expect(merged.content).toBe(NEW_TEXT);
    });

    it('keeps the overwritten text in memory_content_history with the judge values', async () => {
      seedPair();
      await save('incremental');

      const rows = DatabaseUtils.all(db, 'SELECT * FROM memory_content_history', []) as Array<Record<string, unknown>>;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        memory_id: 'mem_old',
        reason: 'near_duplicate_merge',
        content: OLD_TEXT,
        importance: 0.4,
        num_times: 2,
        fact_containment: 1,
        word_containment: 1,
      });
      expect(JSON.parse(rows[0]!.tags as string)).toEqual(['a']);
      expect(rows[0]!.content_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(rows[0]!.replaced_by_content_sha256).toMatch(/^[0-9a-f]{64}$/);
      const snapshot = JSON.parse(rows[0]!.row_snapshot as string);
      expect(snapshot).toMatchObject({ id: 'mem_old', type: 'semantic', owner_id: 'owner-a', project_id: 'proj-a', privacy_scope: 'private' });
      expect(snapshot).not.toHaveProperty('content');
      expect(rows[0]!.content_sha256).not.toBe(rows[0]!.replaced_by_content_sha256);
    });

    it('inserts a new row and gives no incremental hint when no candidate passes', async () => {
      insertMemory(db, { id: 'mem_top', type: 'semantic', content: OTHER_TEXT, owner_id: 'owner-a', project_id: 'proj-a' });
      searchMock.mockResolvedValue([hit('mem_top', 0.95)]);

      const data = await save('incremental');

      expect(data.memory_id).not.toBe('mem_top');
      expect(data.similarity_warning.action).toBe('warned');
      expect(data.similarity_warning.suggestion).toBeUndefined();
      expect(DatabaseUtils.all(db, 'SELECT id FROM memory_content_history', [])).toHaveLength(0);
      const top = DatabaseUtils.get(db, 'SELECT content FROM memory_item WHERE id = ?', ['mem_top']) as { content: string };
      expect(top.content).toBe(OTHER_TEXT);
    });

    it('gives the incremental hint on a plain save when a candidate passes, without merging', async () => {
      seedPair();
      const data = await save();

      expect(data.memory_id).not.toBe('mem_old');
      expect(data.similarity_warning.action).toBe('warned');
      expect(data.similarity_warning.suggestion).toBe('incremental');
      expect(DatabaseUtils.all(db, 'SELECT id FROM memory_content_history', [])).toHaveLength(0);
    });

    it('does not merge when the history table is missing, because the old text could not be kept', async () => {
      seedPair();
      db.exec('DROP TABLE memory_content_history');

      const data = await save('incremental');

      expect(data.memory_id).not.toBe('mem_old');
      expect(data.similarity_warning.suggestion).toBeUndefined();
      const old = DatabaseUtils.get(db, 'SELECT content FROM memory_item WHERE id = ?', ['mem_old']) as { content: string };
      expect(old.content).toBe(OLD_TEXT);
    });

    it('records update_mode and the judge values in the write telemetry', async () => {
      seedPair();
      const record = vi.fn();
      context.services.telemetryService = {
        record,
        hasPriorWriteWithContentHash: () => false,
      } as unknown as NonNullable<ToolContext['services']['telemetryService']>;

      await save('incremental');

      const completed = record.mock.calls.map(([event]) => event).find((e) => e.eventType === 'memory.write.completed');
      expect(completed.extraData).toMatchObject({
        dedup_action: 'merged',
        update_mode: 'incremental',
        merge_judge: { accepted: true, merged: true, fact_containment: 1, word_containment: 1 },
      });
    });

    it('re-judges on the text read just before overwriting and records those values', async () => {
      insertMemory(db, { id: 'mem_old', type: 'semantic', content: OLD_TEXT, owner_id: 'owner-a', project_id: 'proj-a' });
      searchMock.mockResolvedValue([hit('mem_old', 0.9)]);
      const allSpy = vi.spyOn(DatabaseUtils, 'all').mockImplementation((_db, sql, params) => {
        if (String(sql).includes('SELECT id, content FROM memory_item')) {
          // 검색 때는 옛 본문을 돌려주고, 그 뒤에 다른 쓰기가 본문을 바꾼 것으로 만든다
          db.prepare('UPDATE memory_item SET content = ? WHERE id = ?').run(OTHER_TEXT, 'mem_old');
          return [{ id: 'mem_old', content: OLD_TEXT }] as never;
        }
        return [] as never;
      });
      const record = vi.fn();
      context.services.telemetryService = {
        record,
        hasPriorWriteWithContentHash: () => false,
      } as unknown as NonNullable<ToolContext['services']['telemetryService']>;

      const data = await save('incremental');
      allSpy.mockRestore();

      expect(data.memory_id).not.toBe('mem_old');
      expect(data.similarity_warning.suggestion).toBeUndefined();
      const row = DatabaseUtils.get(db, 'SELECT content FROM memory_item WHERE id = ?', ['mem_old']) as { content: string };
      expect(row.content).toBe(OTHER_TEXT);
      const completed = record.mock.calls.map(([event]) => event).find((e) => e.eventType === 'memory.write.completed');
      expect(completed.extraData.merge_judge).toMatchObject({ accepted: false, merged: false });
      expect(completed.extraData.merge_judge.fact_containment).toBeLessThan(1);
    });

    it('records the judge values of the first candidate when none passes', async () => {
      insertMemory(db, { id: 'mem_top', type: 'semantic', content: OTHER_TEXT, owner_id: 'owner-a', project_id: 'proj-a' });
      searchMock.mockResolvedValue([hit('mem_top', 0.95)]);
      const record = vi.fn();
      context.services.telemetryService = {
        record,
        hasPriorWriteWithContentHash: () => false,
      } as unknown as NonNullable<ToolContext['services']['telemetryService']>;

      await save();

      const completed = record.mock.calls.map(([event]) => event).find((e) => e.eventType === 'memory.write.completed');
      expect(completed.extraData.update_mode).toBeNull();
      expect(completed.extraData.merge_judge).toMatchObject({ accepted: false });
      expect(completed.extraData.merge_judge.fact_containment).toBeLessThan(1);
    });
  });

  it('incremental without candidates inserts new row', async () => {
    searchMock.mockResolvedValue([]);

    const result = await handleMemoryItem(
      {
        type: 'episodic',
        content: 'brand new episode',
        update_mode: 'incremental',
      },
      context,
      baseCtx('episodic'),
      host,
    );
    const data = parsePayload(result);
    expect(data.memory_id).toBeDefined();
    expect(data.similarity_warning).toBeUndefined();
  });

  it('procedural incremental hit skips near-dup merge', async () => {
    insertMemory(db, {
      id: 'mem_proc',
      type: 'procedural',
      content: 'proc old',
      owner_id: 'owner-a',
      project_id: 'proj-a',
      workflow_name: 'wf',
      skill_name: 'sk',
      steps: '["step1"]',
    });

    searchMock.mockResolvedValue([
      { memory_id: 'mem_sem', similarity: 0.99, content: 'near dup semantic', type: 'semantic', owner_id: 'owner-a', project_id: 'proj-a' },
    ]);

    const result = await handleMemoryItem(
      {
        type: 'procedural',
        content: 'proc updated',
        workflow_name: 'wf',
        skill_name: 'sk',
        steps: '["step2"]',
        update_mode: 'incremental',
      },
      context,
      baseCtx('procedural'),
      host,
    );
    const data = parsePayload(result);

    expect(data.memory_id).toBe('mem_proc');
    expect(searchMock).not.toHaveBeenCalled();
    expect(data.similarity_warning).toBeUndefined();

    const row = DatabaseUtils.get(db, 'SELECT steps FROM memory_item WHERE id = ?', ['mem_proc']) as { steps: string };
    expect(JSON.parse(row.steps)).toEqual(['step1', 'step2']);
  });

  it('sets truncated when vector search returns limit hits', async () => {
    insertMemory(db, {
      id: 'mem_trunc',
      type: 'semantic',
      content: OVERLAPPING_BASE,
      owner_id: 'owner-a',
      project_id: 'proj-a',
    });

    const hits = Array.from({ length: 8 }, (_, index) => ({
      memory_id: index === 0 ? 'mem_trunc' : `mem_extra_${index}`,
      similarity: 0.9 - index * 0.01,
      content: index === 0 ? OVERLAPPING_BASE : UNRELATED_A,
      type: 'semantic',
      owner_id: 'owner-a',
      project_id: 'proj-a',
    }));

    for (let index = 1; index < 8; index++) {
      insertMemory(db, {
        id: `mem_extra_${index}`,
        type: 'semantic',
        content: UNRELATED_A,
        owner_id: 'owner-a',
        project_id: 'proj-a',
      });
    }

    searchMock.mockResolvedValue(hits);

    const result = await handleMemoryItem(
      { type: 'semantic', content: OVERLAPPING_VARIANT },
      context,
      baseCtx('semantic'),
      host,
    );
    const data = parsePayload(result);

    expect(data.similarity_warning?.truncated).toBe(true);
  });

  it('disables lexical gate when floor is 0', async () => {
    configSpy.mockReturnValue({
      ...configModule.mementoConfig,
      rememberDedupMode: 'warn',
      rememberDedupThreshold: 0.85,
      rememberDedupLexicalFloor: 0,
      rememberMergeFactFloor: 1,
      rememberMergeWordFloor: 1,
    });

    insertMemory(db, {
      id: 'mem_gate_off',
      type: 'semantic',
      content: UNRELATED_A,
      owner_id: 'owner-a',
      project_id: 'proj-a',
    });

    searchMock.mockResolvedValue([
      {
        memory_id: 'mem_gate_off',
        similarity: 0.92,
        content: UNRELATED_A,
        type: 'semantic',
        owner_id: 'owner-a',
        project_id: 'proj-a',
      },
    ]);

    const result = await handleMemoryItem(
      { type: 'semantic', content: UNRELATED_B },
      context,
      baseCtx('semantic'),
      host,
    );
    const data = parsePayload(result);

    expect(data.similarity_warning?.count).toBe(1);
    expect(data.similarity_warning?.candidates[0].lexical_overlap).toBeLessThan(0.15);
    expect(data.similarity_warning?.suggestion).toBeUndefined();
  });

  it('drops candidates when content lookup fails', async () => {
    const allSpy = vi.spyOn(DatabaseUtils, 'all').mockImplementation(() => {
      throw new Error('db read failed');
    });

    insertMemory(db, {
      id: 'mem_lookup_fail',
      type: 'semantic',
      content: OVERLAPPING_BASE,
      owner_id: 'owner-a',
      project_id: 'proj-a',
    });

    searchMock.mockResolvedValue([
      {
        memory_id: 'mem_lookup_fail',
        similarity: 0.92,
        content: OVERLAPPING_BASE,
        type: 'semantic',
        owner_id: 'owner-a',
        project_id: 'proj-a',
      },
    ]);

    const result = await findNearDuplicateCandidates(
      db,
      OVERLAPPING_VARIANT,
      { type: 'semantic', ownerId: 'owner-a', projectId: 'proj-a' },
      0.85,
      context,
      host,
    );

    expect(result.candidates).toEqual([]);
    expect(host.logWarning).toHaveBeenCalledWith(
      'near-dup candidate content lookup failed (fail-open)',
      expect.objectContaining({ candidate_count: 1 }),
    );

    allSpy.mockRestore();
  });
});

describe('buildRelatedMemories (#1920)', () => {
  const cand = (id: string) => ({ id, similarity: 0.9, lexical_overlap: 0.5 });
  const opts = { type: 'semantic' as const, excludeId: null, max: 3, note: 'n' };

  it('keeps order and stops at max', () => {
    const previews = new Map([['a', 'A'], ['b', 'B'], ['c', 'C']]);
    const out = buildRelatedMemories([cand('a'), cand('b'), cand('c')], previews, { ...opts, max: 2 });
    expect(out?.items.map((i) => i.memory_id)).toEqual(['a', 'b']);
    expect(out?.items[0]).toEqual({ memory_id: 'a', type: 'semantic', summary: 'A' });
  });

  it('skips excludeId and empty summaries, then fills up to max', () => {
    const previews = new Map([['a', 'A'], ['b', ''], ['c', 'C'], ['d', 'D']]);
    const out = buildRelatedMemories(
      [cand('a'), cand('b'), cand('c'), cand('d')],
      previews,
      { ...opts, excludeId: 'a', max: 2 },
    );
    expect(out?.items.map((i) => i.memory_id)).toEqual(['c', 'd']);
  });

  it('returns undefined for max 0 or no usable item', () => {
    const previews = new Map([['a', 'A']]);
    expect(buildRelatedMemories([cand('a')], previews, { ...opts, max: 0 })).toBeUndefined();
    expect(buildRelatedMemories([cand('a')], previews, { ...opts, excludeId: 'a' })).toBeUndefined();
    expect(buildRelatedMemories([], previews, opts)).toBeUndefined();
  });
});

describe('remember related_memories in response (#1920)', () => {
  let db: Database.Database;
  let context: ToolContext;
  let host: RememberToolHost;
  let searchMock: ReturnType<typeof vi.fn>;
  let embedMock: ReturnType<typeof vi.fn>;
  let configSpy: ReturnType<typeof vi.spyOn>;

  const BASE = '프로젝트 memento near-dup 어휘 겹침 테스트 공통 문장 본문';

  beforeEach(() => {
    db = new Database(':memory:');
    initializeTestDatabase(db);
    db.exec(memoryContentHistoryDdl());
    searchMock = vi.fn().mockResolvedValue([]);
    embedMock = vi.fn().mockResolvedValue({ embedding: [0.1, 0.2, 0.3] });
    configSpy = vi.spyOn(configModule, 'mementoConfig', 'get').mockReturnValue({
      ...configModule.mementoConfig,
      rememberDedupMode: 'warn',
      rememberDedupThreshold: 0.85,
      rememberDedupLexicalFloor: 0.3,
      rememberRelatedMax: 3,
      rememberRelatedSummaryChars: 120,
    });
    const unified = {
      generateEmbedding: embedMock,
      getCurrentProviderName: vi.fn().mockReturnValue('mock'),
    };
    context = {
      db,
      services: {
        embeddingService: {
          isAvailable: () => true,
          getUnifiedEmbeddingService: () => unified,
        } as ToolContext['services']['embeddingService'],
        vectorSearchEngine: {
          initialize: vi.fn(),
          search: searchMock,
        } as unknown as ToolContext['services']['vectorSearchEngine'],
      },
    };
    host = createHost();
  });

  afterEach(() => {
    db.close();
    vi.restoreAllMocks();
  });

  function seed(count: number, content: (i: number) => string = () => BASE): string[] {
    const ids: string[] = [];
    const hits = [];
    for (let i = 0; i < count; i++) {
      const id = `mem_${i}`;
      ids.push(id);
      insertMemory(db, { id, type: 'semantic', content: content(i), owner_id: 'owner-a', project_id: 'proj-a' });
      hits.push({
        memory_id: id,
        similarity: 0.95 - i * 0.01,
        type: 'semantic',
        owner_id: 'owner-a',
        project_id: 'proj-a',
      });
    }
    searchMock.mockResolvedValue(hits);
    return ids;
  }

  async function save(params: Partial<RememberParams> = {}) {
    const result = await handleMemoryItem(
      { type: 'semantic', content: `${BASE} 추가`, ...params } as RememberParams,
      context,
      baseCtx('semantic'),
      host,
    );
    return JSON.parse(result.content[0].text);
  }

  it('lists top N candidates in similarity order and cuts at N', async () => {
    seed(5);
    const data = await save();
    expect(data.related_memories.note).toBe(RELATED_MEMORIES_NOTE);
    expect(data.related_memories.items).toEqual([
      { memory_id: 'mem_0', type: 'semantic', summary: BASE },
      { memory_id: 'mem_1', type: 'semantic', summary: BASE },
      { memory_id: 'mem_2', type: 'semantic', summary: BASE },
    ]);
    expect(data.similarity_warning.count).toBe(5);
  });

  it('truncates summaries to M code points plus an ellipsis and flattens whitespace', async () => {
    configSpy.mockReturnValue({ ...configModule.mementoConfig, rememberRelatedSummaryChars: 20 });
    seed(1, () => `프로젝트 memento\n어휘 겹침\t테스트 공통 문장 본문 ${BASE}`);
    const summary: string = (await save()).related_memories.items[0].summary;
    expect([...summary]).toHaveLength(21);
    expect(summary.endsWith('…')).toBe(true);
    expect(summary).not.toMatch(/[\n\t]/);
  });

  it('strips control and format characters from summaries', async () => {
    seed(1, () => `${BASE}\u0001\u0007\u200b\u202e\u{e0041} 끝`);
    const summary: string = (await save()).related_memories.items[0].summary;
    expect(summary).toBe(`${BASE} 끝`);
  });

  it('leaves related_memories out for a caller scope that cannot read memories, and similarity_warning carries no text', async () => {
    seed(3);
    context.canReadMemories = false;
    const data = await save();
    expect(data).not.toHaveProperty('related_memories');
    expect(data.similarity_warning.count).toBe(3);
    for (const candidate of data.similarity_warning.candidates) {
      expect(Object.keys(candidate).sort()).toEqual(['id', 'lexical_overlap', 'similarity']);
    }
    expect(JSON.stringify(data)).not.toContain(BASE);
  });

  it('keeps related_memories for a caller scope that can read memories', async () => {
    seed(3);
    context.canReadMemories = true;
    const data = await save();
    expect(data.related_memories.items).toHaveLength(3);
  });

  it('never reaches another owner through the owner argument: a read-only-blocked caller gets nothing, a reading caller only its own scope', async () => {
    seed(3);
    context.canReadMemories = false;
    const blocked = await handleMemoryItem(
      { type: 'semantic', content: `${BASE} 추가` } as RememberParams,
      context,
      baseCtx('semantic', { ownerId: 'owner-a' }),
      host,
    );
    expect(JSON.parse(blocked.content[0].text)).not.toHaveProperty('related_memories');

    context.canReadMemories = true;
    const otherOwner = await handleMemoryItem(
      { type: 'semantic', content: `${BASE} 추가` } as RememberParams,
      context,
      baseCtx('semantic', { ownerId: 'owner-b' }),
      host,
    );
    const data = JSON.parse(otherOwner.content[0].text);
    expect(data).not.toHaveProperty('related_memories');
    expect(data).not.toHaveProperty('similarity_warning');
  });

  it('adds no related_memories key and keeps the response shape when there is no candidate', async () => {
    const data = await save();
    expect(data).not.toHaveProperty('related_memories');
    expect(Object.keys(data).sort()).toEqual(
      ['embedding_pending', 'memory_id', 'message', 'type'].sort(),
    );
  });

  it('omits related_memories but keeps similarity_warning when max is 0', async () => {
    seed(2);
    configSpy.mockReturnValue({ ...configModule.mementoConfig, rememberRelatedMax: 0 });
    const data = await save();
    expect(data).not.toHaveProperty('related_memories');
    expect(data.similarity_warning.count).toBe(2);
  });

  it('leaves the merge target out of related_memories on auto merge', async () => {
    seed(3);
    const data = await save({ update_mode: 'incremental' });
    expect(data.similarity_warning.action).toBe('merged');
    expect(data.memory_id).toBe('mem_0');
    expect(data.related_memories.items.map((i: { memory_id: string }) => i.memory_id)).toEqual(['mem_1', 'mem_2']);
  });

  it('still fills N items after the merge target is left out', async () => {
    seed(5);
    const data = await save({ update_mode: 'incremental' });
    expect(data.related_memories.items.map((i: { memory_id: string }) => i.memory_id)).toEqual(['mem_1', 'mem_2', 'mem_3']);
  });

  it('costs no extra vector search, embedding, or content SELECT', async () => {
    const selectSpy = vi.spyOn(DatabaseUtils, 'all');
    const countContentSelects = () => selectSpy.mock.calls.filter(
      (call) => String(call[1]).includes('SELECT id, content FROM memory_item'),
    ).length;

    await save();
    expect([searchMock.mock.calls.length, embedMock.mock.calls.length, countContentSelects()]).toEqual([1, 1, 0]);

    searchMock.mockClear();
    embedMock.mockClear();
    selectSpy.mockClear();
    seed(4);
    await save();
    expect([searchMock.mock.calls.length, embedMock.mock.calls.length, countContentSelects()]).toEqual([1, 1, 1]);
  });

  it('caps the serialized size at note + N * (M + 80) + 200 chars (<= half that in tokens, chars/2)', async () => {
    seed(8, () => `가나다라마바사 ${'한국어 본문 '.repeat(100)}`);
    const data = await save({ content: `가나다라마바사 ${'한국어 본문 '.repeat(100)} 추가` });
    const N = 3;
    const M = 120;
    const limit = RELATED_MEMORIES_NOTE.length + N * (M + 80) + 200;
    const size = JSON.stringify(data.related_memories).length;
    expect(data.related_memories.items).toHaveLength(N);
    expect(size).toBeLessThanOrEqual(limit);
    expect(Math.ceil(size / 2)).toBeLessThanOrEqual(Math.ceil(limit / 2));
  });
});
