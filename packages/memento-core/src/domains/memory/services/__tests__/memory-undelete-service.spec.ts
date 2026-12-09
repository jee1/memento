/**
 * #2004: 소프트 삭제된 기억 되살리기. recall(전문, 벡터)에 다시 나오고 다음 망각 정리에서 다시 고르지 않는다.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { cleanupTestDatabase, createTestMemory, setupTestDatabase, startRecallStatsAt } from '../../../../test/helpers/test-database.js';
import { mementoConfig } from '../../../../shared/config/index.js';
import { getEmbeddingModelFilter } from '../../../../shared/config/embedding-models.js';
import { DAY_MS } from '../../../../shared/utils/date.js';
import { encodeFloat32Embedding } from '../../../../shared/utils/embedding-serialization.js';
import { replaceMemoryEmbedding } from '../../../../shared/utils/memory-embedding-write.js';
import { expectedDimensions, normalizeProvider } from '../../../embedding/index.js';
import { hardDeleteMemoryItem, softDeleteMemoryItem } from '../../../forgetting/index.js';
import { ForgettingPolicyService } from '../../../forgetting/services/forgetting-policy-service.js';
import { listSoftDeletedMemories } from '../../../forgetting/repositories/memory-delete-transitions.js';
import { SearchEngine } from '../../../search/algorithms/search-engine.js';
import { executeKnnQuery } from '../../../search/repositories/vector-search/vector-search-knn-query.js';
import { resolveRuntimeVectorContext } from '../../../search/repositories/vector-search/vector-search-runtime-context.js';
import { sqliteRepositoryProvider } from '../../../../infrastructure/database/factories/sqlite-repository-provider.js';
import { undeleteMemory } from '../memory-undelete-service.js';

const provider = normalizeProvider(mementoConfig.embeddingProvider);
const dims = expectedDimensions(provider);
const axisVector = (axis: number) => Array.from({ length: dims }, (_, i) => (i === axis ? 1 : 0));

/** 재색인이 부르는 모양만 흉내 낸다. 저장은 운영 경로와 같은 replaceMemoryEmbedding 으로 vec 트리거를 탄다 */
function stubEmbeddingService(vector: number[]) {
  return {
    isAvailable: () => true,
    createAndStoreEmbedding: vi.fn(async (db: Database.Database, memoryId: string) => {
      replaceMemoryEmbedding(db, {
        memoryId,
        contentHash: 'test',
        provider,
        projectionType: 'native',
        embedding: encodeFloat32Embedding(vector),
        dim: dims,
        model: getEmbeddingModelFilter(provider) ?? provider,
        dimensions: dims,
        normalized: 1,
        createdBy: 'test',
      });
      return { embedding: vector, provider };
    }),
  };
}

function knnIds(db: Database.Database, vector: number[]): string[] {
  return executeKnnQuery({
    db,
    effectiveQueryVector: vector,
    runtimeContext: resolveRuntimeVectorContext(db, provider),
    scope: {},
    options: { limit: 5, threshold: 0, includeContent: true },
  }).map((row) => row.memory_id);
}

async function textRecallIds(db: Database.Database, query: string): Promise<string[]> {
  const result = await new SearchEngine(sqliteRepositoryProvider).search(db, { query, limit: 10 });
  return result.items.map((item) => item.id);
}

describe('undeleteMemory (#2004)', () => {
  let db: Database.Database;

  beforeEach(async () => {
    db = await setupTestDatabase();
    startRecallStatsAt(db, new Date('2000-01-01T00:00:00Z'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanupTestDatabase(db);
  });

  it('망각 정리가 지운 기억을 되살리면 전문 recall 에 나오고 다음 정리에서 후보가 되지 않는다', async () => {
    const marker = `undelete2004_${Date.now()}`;
    const memoryId = createTestMemory(db, { content: `Grace period memory ${marker}`, type: 'episodic', importance: 0.01 });
    db.prepare('UPDATE memory_item SET created_at = ? WHERE id = ?').run(new Date(Date.now() - 60 * DAY_MS).toISOString(), memoryId);

    const policy = new ForgettingPolicyService();
    vi.spyOn(policy['forgettingAlgorithm'], 'analyzeForgetCandidates').mockImplementation((memories) =>
      memories.map((m) => ({
        memory_id: m.id,
        forget_score: 0.95,
        reason: '사용되지 않음',
        features: { recency: 0, usage: 0, duplication_ratio: 0, importance: 0.01, pinned: false },
      })),
    );

    expect((await policy.executeMemoryCleanup(db)).softDeleted).toContain(memoryId);
    expect(await textRecallIds(db, marker)).not.toContain(memoryId);

    const result = await undeleteMemory(db, memoryId, { actor: 'session:abc' });
    expect(result).toMatchObject({ kind: 'undeleted', memory_id: memoryId, type: 'episodic', expires_by_age: false, reindex: null });
    expect(
      db.prepare('SELECT action, reason, policy, metadata_json FROM memory_forgetting_event WHERE memory_id = ? ORDER BY created_at').all(memoryId),
    ).toEqual([
      expect.objectContaining({ action: 'soft' }),
      { action: 'undelete', reason: 'admin_undelete', policy: 'admin', metadata_json: '{"actor":"session:abc"}' },
    ]);
    expect(db.prepare('SELECT is_deleted, deleted_at FROM memory_item WHERE id = ?').get(memoryId)).toEqual({ is_deleted: 0, deleted_at: null });
    expect(await textRecallIds(db, marker)).toContain(memoryId);

    const next = await policy.executeMemoryCleanup(db);
    expect(next.softDeleted).not.toContain(memoryId);
  });

  it('유예 중 임베딩이 없는 기억은 되살릴 때 재색인해야 벡터 검색에 나온다', async () => {
    const memoryId = createTestMemory(db, { content: 'vector undelete target', type: 'semantic' });
    softDeleteMemoryItem(db, memoryId, { reason: 'test', policy: 'test' });
    const vector = axisVector(3);
    expect(knnIds(db, vector)).not.toContain(memoryId);

    const embeddingService = stubEmbeddingService(vector);
    const result = await undeleteMemory(db, memoryId, { embeddingService });

    expect(result).toMatchObject({ kind: 'undeleted', reindex: { stored: 1, failed: 0 } });
    expect(embeddingService.createAndStoreEmbedding).toHaveBeenCalledTimes(1);
    expect(knnIds(db, vector)).toContain(memoryId);
  });

  it('임베딩 서비스가 없으면 행만 되살리고 재색인 결과는 null 이다', async () => {
    const memoryId = createTestMemory(db, { content: 'no embedding service', type: 'semantic' });
    softDeleteMemoryItem(db, memoryId, { reason: 'test', policy: 'test' });

    expect(await undeleteMemory(db, memoryId)).toMatchObject({ kind: 'undeleted', reindex: null });
    expect(knnIds(db, axisVector(3))).not.toContain(memoryId);
  });

  it('삭제되지 않은 id, 영구 삭제된 id, 없는 id 를 가른다', async () => {
    const live = createTestMemory(db, { content: 'live memory', type: 'semantic' });
    const purged = createTestMemory(db, { content: 'purged memory', type: 'semantic' });
    softDeleteMemoryItem(db, purged, { reason: 'test', policy: 'test' });
    hardDeleteMemoryItem(db, purged, { reason: 'soft_delete_grace_period_expired', policy: 'test' });

    expect(await undeleteMemory(db, live)).toEqual({ kind: 'rejected', reason: 'not_deleted' });
    expect(await undeleteMemory(db, purged)).toEqual({ kind: 'rejected', reason: 'purged' });
    expect(await undeleteMemory(db, 'mem_missing_2004')).toEqual({ kind: 'rejected', reason: 'not_found' });
  });

  it('working 은 만료가 created_at 기준이라고 응답에 알린다', async () => {
    const memoryId = createTestMemory(db, { content: 'working scratch', type: 'working' });
    softDeleteMemoryItem(db, memoryId, { reason: 'working TTL 만료', policy: 'test' });

    expect(await undeleteMemory(db, memoryId)).toMatchObject({ kind: 'undeleted', expires_by_age: true });
  });

  it('살아 있는 기억으로 대체된 기억은 되살려도 가려진다고 알린다', async () => {
    const newer = createTestMemory(db, { content: 'newer fact', type: 'semantic' });
    const older = createTestMemory(db, { content: 'older fact', type: 'semantic' });
    db.prepare('UPDATE memory_item SET superseded_by = ? WHERE id = ?').run(newer, older);
    softDeleteMemoryItem(db, older, { reason: 'test', policy: 'test' });

    expect(listSoftDeletedMemories(db, { limit: 10, offset: 0 }).items[0]).toMatchObject({
      id: older,
      superseded_by: newer,
      hidden_by_supersede: true,
    });
    expect(await undeleteMemory(db, older)).toMatchObject({
      kind: 'undeleted',
      superseded_by: newer,
      hidden_by_supersede: true,
    });
  });
});

describe('listSoftDeletedMemories (#2004)', () => {
  let db: Database.Database;

  beforeEach(async () => {
    db = await setupTestDatabase();
  });

  afterEach(async () => {
    delete process.env.SOFT_DELETE_GRACE_PERIOD_DAYS;
    await cleanupTestDatabase(db);
  });

  it('유예 만료일, 내용 앞부분, 최근 삭제 사유와 망각 점수를 싣고 살아 있는 기억은 뺀다', () => {
    process.env.SOFT_DELETE_GRACE_PERIOD_DAYS = '7';
    createTestMemory(db, { content: 'still alive', type: 'semantic' });
    const memoryId = createTestMemory(db, { content: 'x'.repeat(300), type: 'episodic' });
    softDeleteMemoryItem(db, memoryId, { reason: '사용되지 않음', policy: 'forgetting-policy-default', forgetScore: 0.91, ttlDays: 30 });
    db.prepare('UPDATE memory_item SET deleted_at = ? WHERE id = ?').run('2026-12-17T07:17:00.000Z', memoryId);

    const page = listSoftDeletedMemories(db, { limit: 10, offset: 0 });

    expect(page.total).toBe(1);
    expect(page.grace_period_days).toBe(7);
    expect(page.items).toEqual([
      {
        id: memoryId,
        type: 'episodic',
        deleted_at: '2026-12-17T07:17:00.000Z',
        grace_expires_at: '2026-12-24T07:17:00.000Z',
        content_preview: 'x'.repeat(200),
        superseded_by: null,
        hidden_by_supersede: false,
        delete_reason: '사용되지 않음',
        delete_policy: 'forgetting-policy-default',
        forget_score: 0.91,
      },
    ]);
  });

  it('망각 정리가 영구 삭제하지 않는 user-directive 기억은 만료일이 null 이다', () => {
    const memoryId = createTestMemory(db, { content: 'directive', type: 'semantic', tags: ['user-directive'] });
    softDeleteMemoryItem(db, memoryId, { reason: 'manual', policy: 'manual-forget' });

    expect(listSoftDeletedMemories(db, { limit: 10, offset: 0 }).items[0]).toMatchObject({ id: memoryId, grace_expires_at: null });
  });
});
