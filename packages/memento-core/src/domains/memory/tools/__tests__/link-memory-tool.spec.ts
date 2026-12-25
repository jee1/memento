/**
 * link_memory 도구의 판정 기록과 거절 꼴을 진짜 스키마에서 확인한다.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDatabase, createMementoCore, type MementoCoreInstance } from '../../../../index.js';
import { encodeFloat32Embedding } from '../../../../shared/utils/embedding-serialization.js';
import { LOCAL_EMBEDDING_MODEL } from '../../../../shared/config/embedding-models.js';
import type { ToolContext } from '../../../../tools/types.js';
import { logger } from '../../../../shared/utils/logger.js';
import { LinkMemoryTool } from '../link-memory-tool.js';

let core: MementoCoreInstance;

beforeAll(async () => {
  core = await createMementoCore({ dbPath: ':memory:' });
  await core.services.batchScheduler?.stop();
}, 60_000);

afterAll(() => {
  closeDatabase(core.db);
});

beforeEach(() => {
  core.db.exec('DELETE FROM memory_embedding');
  core.db.exec('DELETE FROM memory_item');
});

const TARGETS = ['남쪽 창고 짐', '북쪽 창고 짐'];
/** 답의 칸은 여기 한 곳에만 적는다 */
const ANSWER = {
  earlier_target: TARGETS[0],
  target: TARGETS[1],
  link: true,
};

function minutesAgo(n: number): string {
  return new Date(Date.now() - n * 60000).toISOString();
}

/** NEWER_VECTOR 와 코사인이 cos 인 벡터 */
function vectorWithCosine(cos: number): number[] {
  const v = new Array(LOCAL_EMBEDDING_MODEL.dimensions).fill(0);
  v[0] = cos;
  v[1] = Math.sqrt(1 - cos * cos);
  return v;
}

const OLDER_VECTOR = vectorWithCosine(0.8);

interface MemoryOverrides {
  type?: string;
  content?: string;
  tags?: string | null;
  ownerId?: string | null;
  projectId?: string | null;
  privacyScope?: string | null;
  createdAt?: string;
  isDeleted?: number;
  supersededBy?: string | null;
  originSource?: string | null;
  vector?: number[] | null;
}

function insertMemory(id: string, overrides: MemoryOverrides = {}): void {
  const row = {
    type: 'episodic',
    content: '#1234 창고 이전 기록',
    tags: null as string | null,
    ownerId: 'owner-a' as string | null,
    projectId: 'proj-a' as string | null,
    privacyScope: 'private' as string | null,
    createdAt: minutesAgo(30),
    isDeleted: 0,
    supersededBy: null as string | null,
    originSource: null as string | null,
    vector: OLDER_VECTOR as number[] | null,
    ...overrides,
  };
  core.db
    .prepare(
      `INSERT INTO memory_item (id, type, content, tags, owner_id, project_id, privacy_scope, created_at, is_deleted, superseded_by, origin_source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, row.type, row.content, row.tags, row.ownerId, row.projectId, row.privacyScope, row.createdAt, row.isDeleted, row.supersededBy, row.originSource);
  if (row.vector !== null) {
    core.db
      .prepare(
        `INSERT INTO memory_embedding (memory_id, embedding_provider, projection_type, embedding, dim, dimensions, model)
         VALUES (?, 'minilm', 'native', ?, ?, ?, ?)`,
      )
      .run(id, encodeFloat32Embedding(row.vector), LOCAL_EMBEDDING_MODEL.dimensions, LOCAL_EMBEDDING_MODEL.dimensions, LOCAL_EMBEDDING_MODEL.storedName);
  }
}

interface SeedOptions {
  older?: MemoryOverrides;
  newer?: MemoryOverrides;
  /** 함께 넣을 다른 살아 있는 행 (대체 대상 등) */
  extraLive?: string[];
}

function seed(options: SeedOptions = {}): { olderId: string; newerId: string } {
  const olderId = 'mem_older';
  const newerId = 'mem_newer';
  insertMemory(olderId, { createdAt: minutesAgo(30), ...options.older });
  insertMemory(newerId, { createdAt: minutesAgo(5), ...options.newer });
  for (const id of options.extraLive ?? []) insertMemory(id, { content: '번호 없는 기록', createdAt: minutesAgo(10) });
  return { olderId, newerId };
}

function makeContext(overrides: Partial<ToolContext> = {}) {
  const record = vi.fn();
  const context = {
    db: core.db,
    boundAgentId: 'owner-a',
    boundProjectId: 'proj-a',
    services: { telemetryService: { record } },
    ...overrides,
  } as unknown as ToolContext;
  return { context, record };
}

const tool = new LinkMemoryTool();
const REJECTION = {
  content: [{ type: 'text', text: JSON.stringify({ success: false, error: 'memory pair not found' }, null, 2) }],
  error: 'memory pair not found',
};

describe('link_memory', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([true, false])('물을 만한 짝이면 판정 %s 을 한 번 기록하고 대상 글은 남기지 않는다', async (link) => {
    const { olderId, newerId } = seed();
    const { context, record } = makeContext();
    const logged = (['debug', 'info', 'warn', 'error'] as const).map((level) => vi.spyOn(logger, level));

    // 서버는 토큰에 묶인 project_id 를 인자에 더해 넘기기도 한다
    const result = await tool.handle(
      { memory_id: newerId, earlier_id: olderId, ...ANSWER, link, project_id: 'proj-a' },
      context,
    );

    const pair = { memory_id: newerId, earlier_id: olderId, link };
    expect(JSON.parse(result.content[0]!.text!)).toEqual({ success: true, ...pair });
    expect(record.mock.calls).toEqual([
      [{ eventType: 'memory.link.judged', outcome: 'success', ownerId: 'owner-a', extraData: pair }],
    ]);
    const everything = JSON.stringify([result, record.mock.calls, logged.map((spy) => spy.mock.calls)]);
    for (const target of TARGETS) expect(everything).not.toContain(target);
  });

  const ATTACHED = JSON.stringify({
    tool: 'remember',
    attachments: [{ kind: 'image', sha256: 'a'.repeat(64), path: 'a.jpg', size_bytes: 10 }],
  });

  it.each<[string, { rows?: SeedOptions; args?: Record<string, string>; context?: Partial<ToolContext> }]>([
    ['없는 새 기억', { args: { memory_id: 'mem_does-not-exist' } }],
    ['없는 앞 기억', { args: { earlier_id: 'mem_does-not-exist' } }],
    ['남의 앞 기억', { rows: { older: { ownerId: 'owner-b' } } }],
    ['두 기억 모두 남의 것', { rows: { older: { ownerId: 'owner-b' }, newer: { ownerId: 'owner-b' } } }],
    ['다른 프로젝트에 묶인 호출자', { context: { boundProjectId: 'proj-b' } }],
    ['자기 자신', { args: { earlier_id: 'mem_newer' } }],
    ['순서를 바꾼 짝', { args: { memory_id: 'mem_older', earlier_id: 'mem_newer' } }],
    ['semantic 인 앞 기억', { rows: { older: { type: 'semantic' } } }],
    ['지워진 앞 기억', { rows: { older: { isDeleted: 1 } } }],
    ['대체된 앞 기억', { rows: { older: { supersededBy: 'mem_live-target' }, extraLive: ['mem_live-target'] } }],
    ['코사인이 모자란 앞 기억', { rows: { newer: { vector: vectorWithCosine(1) }, older: { vector: vectorWithCosine(0.69) } } }],
    ['벡터가 아직 없는 새 기억과 번호가 다른 앞 기억', { rows: { newer: { vector: null }, older: { content: '#5678 창고 이전 기록' } } }],
    ['벡터가 아직 없는 남의 새 기억', { rows: { newer: { vector: null, ownerId: 'owner-b' }, older: { ownerId: 'owner-b' } } }],
    ['첨부 있는 앞 기억', { rows: { older: { originSource: ATTACHED } } }],
    ['번호가 다른 앞 기억', { rows: { older: { content: '#5678 창고 이전 기록' } } }],
    ['읽기 권한 없는 호출자', { context: { canReadMemories: false } }],
  ])('%s: 글자까지 같은 오류를 주고 기록하지 않는다', async (_label, { rows, args, context: overrides }) => {
    const { olderId, newerId } = seed(rows);
    const { context, record } = makeContext(overrides);
    const result = await tool.handle({ memory_id: newerId, earlier_id: olderId, ...ANSWER, ...args }, context);
    expect(result).toEqual(REJECTION);
    expect(record).not.toHaveBeenCalled();
  });

  it('새 기억의 벡터가 아직 저장되지 않아도 답을 받는다', async () => {
    const { olderId, newerId } = seed({ newer: { vector: null } });
    const { context, record } = makeContext();
    const result = await tool.handle({ memory_id: newerId, earlier_id: olderId, ...ANSWER }, context);
    expect(JSON.parse(result.content[0]!.text!)).toMatchObject({ success: true });
    expect(record).toHaveBeenCalledTimes(1);
  });

  it('기록이 실패해도 같은 오류를 주고 경고에 대상 글이 없다', async () => {
    const { olderId, newerId } = seed();
    const record = () => {
      throw new Error('고장');
    };
    const { context } = makeContext({ services: { telemetryService: { record } } } as unknown as Partial<ToolContext>);
    const warn = vi.spyOn(logger, 'warn');
    expect(await tool.handle({ memory_id: newerId, earlier_id: olderId, ...ANSWER }, context)).toEqual(REJECTION);
    expect(warn).toHaveBeenCalledTimes(1);
    for (const target of TARGETS) expect(JSON.stringify(warn.mock.calls)).not.toContain(target);
  });
});
