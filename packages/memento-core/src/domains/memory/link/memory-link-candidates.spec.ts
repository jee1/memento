/**
 * 저장 응답의 물음과 link_memory 가 함께 쓰는 후보 규칙을 진짜 스키마에서 하나씩 확인한다.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDatabase, createMementoCore, type MementoCoreInstance } from '../../../index.js';
import { encodeFloat32Embedding } from '../../../shared/utils/embedding-serialization.js';
import { LOCAL_EMBEDDING_MODEL } from '../../../shared/config/embedding-models.js';
import type { CallerMemoryScope } from '../../../shared/utils/owned-ids.js';
import { findLinkCandidates } from './memory-link-candidates.js';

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

const NEWER_VECTOR = vectorWithCosine(1);
const OLDER_VECTOR = vectorWithCosine(0.8);
const SCOPE = { owner_id: 'owner-a', project_id: 'proj-a' };
const MIN_SIMILARITY = 0.7;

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
  const olderId = 'mem-older';
  const newerId = 'mem-newer';
  insertMemory(olderId, { createdAt: minutesAgo(30), ...options.older });
  insertMemory(newerId, { createdAt: minutesAgo(5), ...options.newer });
  for (const id of options.extraLive ?? []) insertMemory(id, { content: '번호 없는 기록', createdAt: minutesAgo(10) });
  return { olderId, newerId };
}

function query(newerId: string, scope?: CallerMemoryScope) {
  return findLinkCandidates(core.db, newerId, NEWER_VECTOR, scope ?? SCOPE, MIN_SIMILARITY);
}

describe('findLinkCandidates', () => {
  it('기본 행이면 앞 기억 하나를 돌려주고 similarity 가 0.8 에 가깝다', () => {
    const { olderId } = seed();
    const result = query('mem-newer');
    expect(result).toHaveLength(1);
    expect(result[0]!.id).toBe(olderId);
    expect(result[0]!.similarity).toBeCloseTo(0.8, 5);
  });

  describe('하나만 바꾸면 []', () => {
    it.each([
      ['앞 기억이 semantic', { older: { type: 'semantic' } }, undefined],
      ['새 기억이 semantic', { newer: { type: 'semantic' } }, undefined],
      ['owner 다름', { older: { ownerId: 'owner-b' } }, undefined],
      ['project 다름', { older: { projectId: 'proj-b' } }, undefined],
      ['privacy 다름', { older: { privacyScope: 'public' } }, undefined],
      ['앞 기억 is_deleted = 1', { older: { isDeleted: 1 } }, undefined],
      ['앞 기억이 살아 있는 기억에 대체됨', { older: { supersededBy: 'mem-live-target' }, extraLive: ['mem-live-target'] }, undefined],
      ['앞 기억이 새 기억보다 늦음', { older: { createdAt: minutesAgo(1) } }, undefined],
      ['코사인 0.69', { older: { vector: vectorWithCosine(0.69) } }, undefined],
      ['앞 기억 벡터 없음', { older: { vector: null } }, undefined],
      ['번호가 본문 200자 뒤에만 있음', { older: { content: '가'.repeat(200) + '#1234 창고 이전' } }, undefined],
      ['앞 기억에 첨부가 있음', { older: { originSource: JSON.stringify({ tool: 'remember', attachments: [{ kind: 'image', sha256: 'a'.repeat(64), path: 'a.jpg', size_bytes: 10 }] }) } }, undefined],
      ['새 기억에 첨부가 있음', { newer: { originSource: JSON.stringify({ tool: 'remember', attachments: [{ kind: 'image', sha256: 'a'.repeat(64), path: 'a.jpg', size_bytes: 10 }] }) } }, undefined],
      ['scope 의 owner_id 가 새 기억의 owner 와 다름', {}, { owner_id: 'owner-b' }],
    ])('%s', (_label, options, scope) => {
      seed(options as SeedOptions);
      expect(query('mem-newer', scope as CallerMemoryScope | undefined)).toEqual([]);
    });

    it('없는 memoryId', () => {
      seed();
      expect(query('mem-does-not-exist')).toEqual([]);
    });
  });

  it('같은 시각이면 rowid 가 앞선 것만 앞 기억이다', () => {
    const sameTime = minutesAgo(10);
    insertMemory('mem-first', { createdAt: sameTime });
    insertMemory('mem-second', { createdAt: sameTime });
    expect(query('mem-second').map((c) => c.id)).toEqual(['mem-first']);
    expect(query('mem-first')).toEqual([]);
  });

  describe('두 기억 모두 태그에만 번호가 있을 때', () => {
    it.each([
      ['#1234', true],
      ['이슈 1234', true],
      ['PR1234', true],
      ['issue 1234', true],
      ['1234', false],
      ['항목1234', false],
      ['issue-1234', false],
    ])('태그 %s %s', (tag, shouldFind) => {
      insertMemory('mem-older', { content: '창고 이전 기록', tags: JSON.stringify([tag]), createdAt: minutesAgo(30) });
      insertMemory('mem-newer', { content: '창고 이전 둘째 기록', tags: JSON.stringify([tag]), createdAt: minutesAgo(5) });
      const result = query('mem-newer');
      if (shouldFind) {
        expect(result).toHaveLength(1);
        expect(result[0]!.id).toBe('mem-older');
      } else {
        expect(result).toEqual([]);
      }
    });
  });

  it('같은 번호의 앞 기억이 15건이면 찾고 16건이면 []', () => {
    for (let i = 0; i < 15; i++) {
      insertMemory(`mem-bulk-${i}`, { createdAt: minutesAgo(120 - i) });
    }
    insertMemory('mem-newer', { createdAt: minutesAgo(5) });
    expect(query('mem-newer')).toHaveLength(15);

    insertMemory('mem-bulk-15', { createdAt: minutesAgo(104) });
    expect(query('mem-newer')).toEqual([]);
  });

  it.each([
    ['경계에 걸치면', 196, false],
    ['200자에서 딱 끝나면', 195, true],
  ])('번호가 %s 잘린 번호로 읽지 않는다', (_label, before, shouldFind) => {
    const content = `${'가'.repeat(before)}#2175 창고 이전`;
    insertMemory('mem-truncated', { content: '#217 다른 일', createdAt: minutesAgo(40) });
    insertMemory('mem-older', { content: '#2175 창고 이전', createdAt: minutesAgo(30) });
    insertMemory('mem-newer', { content, createdAt: minutesAgo(5) });
    expect(query('mem-newer').map((c) => c.id)).toEqual(shouldFind ? ['mem-older'] : []);
  });

  it('더 긴 번호와 본문 뒤쪽의 언급이 300건을 넘어도 드문 번호의 앞 기록을 찾는다', () => {
    insertMemory('mem-older', { content: '#193 창고 이전', createdAt: minutesAgo(1000) });
    core.db.transaction(() => {
      for (let i = 0; i < 310; i++) {
        const content = i % 2 === 0 ? `#193${i % 10} 다른 일` : `${'가'.repeat(210)}#193`;
        insertMemory(`mem-noise-${i}`, { content, vector: null, createdAt: minutesAgo(900 - i) });
      }
    })();
    insertMemory('mem-newer', { content: '#193 창고 이전 둘째', createdAt: minutesAgo(5) });
    expect(query('mem-newer').map((c) => c.id)).toEqual(['mem-older']);
  });

  it('다른 owner 의 행 16건이 같은 번호를 가져도 결과가 달라지지 않는다', () => {
    for (let i = 0; i < 16; i++) {
      insertMemory(`mem-other-${i}`, { ownerId: 'owner-b', createdAt: minutesAgo(120 - i) });
    }
    insertMemory('mem-older', { createdAt: minutesAgo(30) });
    insertMemory('mem-newer', { createdAt: minutesAgo(5) });
    const result = query('mem-newer');
    expect(result).toHaveLength(1);
    expect(result[0]!.id).toBe('mem-older');
  });

  it('후보 둘이면 유사도가 큰 것이 먼저다', () => {
    insertMemory('mem-high', { vector: vectorWithCosine(0.9), createdAt: minutesAgo(30) });
    insertMemory('mem-low', { vector: vectorWithCosine(0.8), createdAt: minutesAgo(20) });
    insertMemory('mem-newer', { createdAt: minutesAgo(5) });
    const result = query('mem-newer');
    expect(result).toHaveLength(2);
    expect(result[0]!.id).toBe('mem-high');
    expect(result[1]!.id).toBe('mem-low');
    expect(result[0]!.similarity).toBeGreaterThan(result[1]!.similarity);
  });
});
