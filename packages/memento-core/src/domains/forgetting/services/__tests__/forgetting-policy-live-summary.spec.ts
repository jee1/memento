/** 살아 있는 요약의 원본 일화는 자동 망각 후보가 아니다 (#2162) */
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  cleanupTestDatabase,
  createTestMemory,
  setupTestDatabase,
  startRecallStatsAt,
} from '../../../../test/helpers/test-database.js';
import { DAY_MS } from '../../../../shared/utils/date.js';
import { softDeleteMemoryItem } from '../../repositories/memory-delete-transitions.js';
import { ForgettingPolicyService } from '../forgetting-policy-service.js';

describe('망각 정리: 살아 있는 요약의 원본 일화', () => {
  let db: Database.Database;
  let service: ForgettingPolicyService;

  beforeEach(async () => {
    service = new ForgettingPolicyService();
    db = await setupTestDatabase();
    startRecallStatsAt(db, new Date('2000-01-01T00:00:00Z'));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await cleanupTestDatabase(db);
  });

  /** 200일 동안 안 쓰였고 중요도가 낮아 관계가 없으면 지워지는 일화 */
  function oldEpisodic(): string {
    const id = createTestMemory(db, { content: `old episode ${Math.random()}`, type: 'episodic', importance: 0.1 });
    db.prepare('UPDATE memory_item SET created_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 200 * DAY_MS).toISOString(), id);
    return id;
  }

  function summaryOf(sourceIds: string[]): string {
    const summary = createTestMemory(db, { content: `summary ${Math.random()}`, type: 'semantic', importance: 0.9 });
    const link = db.prepare('INSERT INTO memory_relation (source_id, target_id, relation_type) VALUES (?, ?, ?)');
    for (const id of sourceIds) {
      link.run(summary, id, 'extracted_from');
      link.run(id, summary, 'supported_by');
    }
    return summary;
  }

  const isDeleted = (id: string): boolean =>
    (db.prepare('SELECT is_deleted FROM memory_item WHERE id = ?').get(id) as { is_deleted: number }).is_deleted === 1;

  const softDelete = (id: string) => softDeleteMemoryItem(db, id, { reason: 'test', policy: 'test' });

  it('살아 있는 요약의 원본은 남기고 관계 없는 일화는 지운다', async () => {
    const source = oldEpisodic();
    const unrelated = oldEpisodic();
    summaryOf([source]);

    await service.executeMemoryCleanup(db);

    expect(isDeleted(source)).toBe(false);
    expect(isDeleted(unrelated)).toBe(true);
  });

  it('요약이 소프트 삭제되면 원본은 다시 후보다', async () => {
    const source = oldEpisodic();
    softDelete(summaryOf([source]));

    await service.executeMemoryCleanup(db);

    expect(isDeleted(source)).toBe(true);
  });

  it('요약이 영구 삭제되면 원본은 다시 후보다', async () => {
    const source = oldEpisodic();
    db.prepare('DELETE FROM memory_item WHERE id = ?').run(summaryOf([source]));

    await service.executeMemoryCleanup(db);

    expect(isDeleted(source)).toBe(true);
  });

  it('요약 둘 중 하나만 지워지면 원본은 남는다', async () => {
    const source = oldEpisodic();
    softDelete(summaryOf([source]));
    summaryOf([source]);

    await service.executeMemoryCleanup(db);

    expect(isDeleted(source)).toBe(false);
  });

  it('대체된 요약도 삭제 전까지는 원본을 지킨다', async () => {
    const source = oldEpisodic();
    const older = summaryOf([source]);
    const newer = createTestMemory(db, { content: 'newer fact', type: 'semantic', importance: 0.9 });
    db.prepare('UPDATE memory_item SET superseded_by = ? WHERE id = ?').run(newer, older);

    await service.executeMemoryCleanup(db);

    expect(isDeleted(source)).toBe(false);
  });

  it('통계와 정리의 후보 수가 같고 원본은 전체 수에만 센다', async () => {
    const source = oldEpisodic();
    oldEpisodic();
    summaryOf([source]);

    const stats = await service.generateForgettingStats(db);
    const result = await service.executeMemoryCleanup(db);

    expect(stats.forgetCandidates).toBe(1);
    expect(result.summary.forgetCandidates).toBe(1);
    expect(stats.memoryDistribution.episodic).toBe(2);
  });

  it('실행당 상한을 원본이 차지하지 않는다', async () => {
    vi.stubEnv('FORGETTING_MAX_SOFT_DELETES_PER_RUN', '2');
    const sources = [oldEpisodic(), oldEpisodic(), oldEpisodic()];
    const unrelated = [oldEpisodic(), oldEpisodic()];
    summaryOf(sources);

    const result = await service.executeMemoryCleanup(db);

    expect(result.summary).toMatchObject({ actualSoftDeletes: 2, remainingCandidates: 0 });
    expect(unrelated.map(isDeleted)).toEqual([true, true]);
    expect(sources.map(isDeleted)).toEqual([false, false, false]);
  });
});
