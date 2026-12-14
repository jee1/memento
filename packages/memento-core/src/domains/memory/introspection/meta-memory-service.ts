/**
 * Meta Memory Service
 * 
 * 메타 메모리 통계 수집 및 관리 서비스
 * recall 성공/실패, confidence 점수 등의 통계를 수집합니다.
 */

import Database from 'better-sqlite3';
import { DatabaseUtils } from '../../../shared/utils/database.js';
import { logger } from '../../../shared/utils/logger.js';
import type { RecallResultItem } from '../recall/recall-tool.js';
import type { MetaMemoryStats, GetMetaMemoryStatsParams, MetaMemoryStatsResult } from '../../../shared/types/memory.types.js';
import { selectIdsInScope } from '../../../shared/utils/owned-ids.js';

/**
 * Meta Memory Statistics 업데이트를 위한 CoalescedWrite 확장
 */
interface MetaMemoryStatsWrite {
  memoryId: string;
  recallCount: number;
  successCount: number;
  failureCount: number;
  avgConfidence: number;
  lastRecalledAt: string; // ISO timestamp
}

/** meta_memory_stats 테이블 SELECT row 형태 */
interface MetaMemoryStatsRow {
  memory_id: string;
  recall_count: number;
  success_count: number;
  failure_count: number;
  avg_confidence: number;
  last_recalled_at?: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * 1위 점수에 대한 비율이 이 값 이상이면 recall 성공으로 본다 (#1744).
 * 융합 점수의 절대 축척은 랭킹 가중치와 임베딩 모델마다 달라(#1180, #1694, #1729) 고정 하한이 맞지 않는다.
 * 1위 대비 비율 분포(p10 0.75, p50 0.88)는 두 임베딩 모델에서 같았다.
 */
const RECALL_SUCCESS_RATIO_TO_TOP = 0.8;

function finalScoreOf(item: RecallResultItem): number {
  return Number.isFinite(item.final_score) ? Math.max(0, item.final_score) : 0;
}

/**
 * Meta Memory Service
 * 
 * recall 통계를 수집하고 관리하는 서비스입니다.
 */
export class MetaMemoryService {
  private readonly flushInterval = 100; // 100ms debounce

  constructor(private db: Database.Database) {
    if (!db) {
      throw new Error('Database instance is required');
    }

  }

  /**
   * 쓰인 시각만 남긴다 (memory_injection, #1751)
   *
   * recall_count, 성공, 실패, 신뢰도는 건드리지 않는다. 주입은 recall 판정이 아니라서,
   * 섞으면 1위보다 낮은 주입 항목이 실패로 쌓여 자가 치유가 쓰인 기억을 지운다.
   * 버퍼를 타지 않고 바로 쓴다.
   */
  recordUse(memoryIds: string[]): void {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT INTO meta_memory_stats (memory_id, last_recalled_at) VALUES (?, ?)
      ON CONFLICT(memory_id) DO UPDATE SET last_recalled_at = excluded.last_recalled_at, updated_at = CURRENT_TIMESTAMP
    `);
    this.db.transaction((ids: string[]) => {
      for (const id of ids) stmt.run(id, now);
    })([...new Set(memoryIds)]);
  }

  /**
   * Recall 통계 기록
   * 
   * 검색 결과를 기반으로 각 메모리 항목의 통계를 업데이트합니다.
   * 
   * @param items 검색 결과 항목 배열
   */
  async recordRecall(items: RecallResultItem[]): Promise<void> {
    // 검색 결과가 0개면 통계 업데이트 없음
    if (items.length === 0) {
      return;
    }

    // 같은 호출 내에서 같은 memory_id가 여러 번 나타나는 경우를 처리하기 위해
    // 현재 호출의 항목들을 먼저 수집하여 처리
    // 이렇게 하면 같은 호출 내에서는 버퍼의 값을 확인할 수 있고,
    // 다른 호출 사이에서는 debounce가 작동하여 마지막 호출만 반영됨
    const currentCallBuffer: Map<string, MetaMemoryStatsWrite> = new Map();
    const uniqueMemoryIds = Array.from(
      new Set(
        items
          .map((item) => item.memory_id || item.id)
          .filter((id): id is string => Boolean(id))
      )
    );
    const persistedStatsById = this.readPersistedStatsByIds(uniqueMemoryIds);
    const topScore = Math.max(0, ...items.filter((item) => item.memory_id || item.id).map(finalScoreOf));

    // 각 항목별로 통계 업데이트
    for (const item of items) {
      try {
        const memoryId = item.memory_id || item.id;
        if (!memoryId) {
          logger.warn('MetaMemoryService: memoryId가 없어 통계 업데이트를 건너뜁니다', {
            item_id: item.id,
            has_memory_id: !!item.memory_id
          });
          continue;
        }

        const confidence = topScore > 0 ? finalScoreOf(item) / topScore : 0;
        const isSuccess = confidence >= RECALL_SUCCESS_RATIO_TO_TOP;

        // 현재 통계 조회
        // 같은 호출 내에서 같은 memory_id가 여러 번 나타나는 경우를 처리하기 위해
        // 먼저 현재 호출의 버퍼를 확인하고, 없으면 배치 조회한 DB 값에서 가져옴
        // 다른 호출 사이에서는 debounce가 작동하여 마지막 호출만 반영됨
        let baseStats = persistedStatsById.get(memoryId) ?? this.emptyStats(memoryId);
        
        // 같은 호출 내에서 같은 memory_id가 여러 번 나타나는 경우를 처리
        // 현재 호출의 버퍼에 같은 memoryId가 이미 있으면 그 값을 기반으로 계산
        const currentCallBufferedWrite = currentCallBuffer.get(memoryId);
        if (currentCallBufferedWrite) {
          baseStats = this.mapWriteToMetaMemoryStats(currentCallBufferedWrite, baseStats);
        }

        // 통계 업데이트 계산
        const newRecallCount = baseStats.recall_count + 1;
        const newSuccessCount = baseStats.success_count + (isSuccess ? 1 : 0);
        const newFailureCount = baseStats.failure_count + (isSuccess ? 0 : 1);
        const newAvgConfidence = this.updateAvgConfidence(
          baseStats.avg_confidence,
          baseStats.recall_count,
          confidence
        );
        const lastRecalledAt = new Date().toISOString();

        // 현재 호출의 버퍼에 저장 (같은 호출 내에서 같은 memory_id가 여러 번 나타나는 경우 처리)
        const write: MetaMemoryStatsWrite = {
          memoryId,
          recallCount: newRecallCount,
          successCount: newSuccessCount,
          failureCount: newFailureCount,
          avgConfidence: newAvgConfidence,
          lastRecalledAt
        };
        currentCallBuffer.set(memoryId, write);

        // meta_memory_stats 업데이트를 위한 버퍼에 추가 (debounce 처리)
        this.addToStatsBuffer(write);
      } catch (error) {
        // 개별 항목 처리 실패는 로깅하고 계속 진행
        logger.error('MetaMemoryService: recall 통계 기록 실패', {
          error: error instanceof Error ? error.message : String(error),
          memory_id: item.memory_id || item.id
        });
      }
    }
  }

  /** 통계 버퍼에 추가 */
  private statsBuffer: Map<string, MetaMemoryStatsWrite> = new Map();
  private statsFlushTimer: ReturnType<typeof setTimeout> | null = null;

  private addToStatsBuffer(write: MetaMemoryStatsWrite): void {
    // 같은 memoryId에 대한 연속 업데이트는 마지막 것만 유지 (debounce)
    this.statsBuffer.set(write.memoryId, write);

    // Debounce 타이머 시작
    this.scheduleStatsFlush();
  }

  /**
   * 통계 Flush 스케줄링
   */
  private scheduleStatsFlush(): void {
    // 기존 타이머 취소
    if (this.statsFlushTimer) {
      clearTimeout(this.statsFlushTimer);
    }

    // 새 타이머 시작
    this.statsFlushTimer = setTimeout(async () => {
      await this.flushStats();
    }, this.flushInterval);
  }

  /**
   * 통계 버퍼 내용을 데이터베이스에 flush
   */
  private async flushStats(): Promise<void> {
    if (this.statsBuffer.size === 0) {
      return;
    }

    try {
      const writes = Array.from(this.statsBuffer.values());
      this.statsBuffer.clear();

      await this.flushToDatabase(writes);
    } catch (error) {
      // flush 실패 시 로깅 (버퍼는 이미 비워졌으므로 재시도 불가)
      logger.error('MetaMemoryService: 통계 flush 실패', {
        error: error instanceof Error ? error.message : String(error),
        buffer_size: this.statsBuffer.size
      });
      // 에러를 다시 throw하지 않음 (서비스가 계속 동작하도록)
    }
  }

  /**
   * 평균 confidence 점수 업데이트 (누적 평균).
   * confidence 는 같은 recall 결과의 1위 점수에 대한 비율이다(#1744).
   * `(avg·n + c)/(n+1)` 이라 confidence 식을 바꿔도 저장된 avg_confidence 는
   * 한 번의 recall 로 새 값에 덮이지 않는다. 옛 낮은 값이 섞인 채 여러 번 재recall 되어야
   * hint 의 저신뢰 건수가 내려간다. 운영 DB 일괄 수정은 하지 말고, 필요하면 재측정
   * 스크립트나 recall_count 리셋 후 재수집을 별도 이슈로 다룬다 (#1661).
   *
   * @param currentAvg 현재 평균 confidence
   * @param currentCount 현재 recall_count
   * @param newConfidence 새로운 confidence 점수
   * @returns 업데이트된 평균 confidence 점수
   */
  updateAvgConfidence(
    currentAvg: number,
    currentCount: number,
    newConfidence: number
  ): number {
    const safeAvg = Number.isFinite(Number(currentAvg)) ? Number(currentAvg) : 0;
    const totalConfidence = safeAvg * currentCount;
    const newTotalConfidence = totalConfidence + (Number.isFinite(Number(newConfidence)) ? Number(newConfidence) : 0);
    const newRecallCount = currentCount + 1;
    const result = newRecallCount > 0 ? newTotalConfidence / newRecallCount : 0;
    return Number.isFinite(result) ? result : 0;
  }

  /**
   * 통계 조회 (단일 메모리 ID)
   * 
   * @param memoryId 메모리 ID
   * @returns 통계 정보 (없으면 기본값 반환)
   */
  async getStatsById(memoryId: string): Promise<MetaMemoryStats> {
    if (!memoryId || typeof memoryId !== 'string') {
      logger.warn('MetaMemoryService: 유효하지 않은 memoryId', { memoryId });
      throw new Error('memoryId는 필수이며 문자열이어야 합니다');
    }

    const persisted = this.readPersistedStatsById(memoryId);
    return this.overlayPendingWrite(memoryId, persisted);
  }

  /**
   * DB에 flush된 통계를 배치로 읽는다 (#1478).
   */
  private readPersistedStatsByIds(memoryIds: string[]): Map<string, MetaMemoryStats> {
    const result = new Map<string, MetaMemoryStats>();
    if (memoryIds.length === 0) {
      return result;
    }

    try {
      const placeholders = memoryIds.map(() => '?').join(', ');
      const stmt = this.db.prepare(`
        SELECT 
          memory_id,
          recall_count,
          success_count,
          failure_count,
          avg_confidence,
          last_recalled_at,
          created_at,
          updated_at
        FROM meta_memory_stats
        WHERE memory_id IN (${placeholders})
      `);

      const rows = stmt.all(...memoryIds) as MetaMemoryStatsRow[];
      for (const row of rows) {
        result.set(row.memory_id, this.mapRowToMetaMemoryStats(row));
      }
    } catch (error) {
      logger.error('MetaMemoryService: 통계 배치 조회 실패', {
        error: error instanceof Error ? error.message : String(error),
        memory_ids_count: memoryIds.length
      });
    }

    return result;
  }

  /**
   * DB에 flush된 통계만 읽는다. recordRecall의 debounce last-write-wins 기준값.
   */
  private readPersistedStatsById(memoryId: string): MetaMemoryStats {
    try {
      const stmt = this.db.prepare(`
        SELECT 
          memory_id,
          recall_count,
          success_count,
          failure_count,
          avg_confidence,
          last_recalled_at,
          created_at,
          updated_at
        FROM meta_memory_stats
        WHERE memory_id = ?
      `);

      const row = stmt.get(memoryId) as MetaMemoryStatsRow | undefined;
      if (!row) {
        return this.emptyStats(memoryId);
      }
      return this.mapRowToMetaMemoryStats(row);
    } catch (error) {
      logger.error('MetaMemoryService: 통계 조회 실패', {
        error: error instanceof Error ? error.message : String(error),
        memory_id: memoryId
      });
      return this.emptyStats(memoryId);
    }
  }

  private emptyStats(memoryId: string): MetaMemoryStats {
    return {
      memory_id: memoryId,
      recall_count: 0,
      success_count: 0,
      failure_count: 0,
      avg_confidence: 0.0,
      created_at: new Date(),
      updated_at: new Date()
    };
  }

  private overlayPendingWrite(memoryId: string, persisted: MetaMemoryStats): MetaMemoryStats {
    const pending = this.statsBuffer.get(memoryId);
    if (!pending) {
      return persisted;
    }
    return this.mapWriteToMetaMemoryStats(pending, persisted);
  }

  private mapWriteToMetaMemoryStats(
    write: MetaMemoryStatsWrite,
    persisted: MetaMemoryStats
  ): MetaMemoryStats {
    return this.mapRowToMetaMemoryStats({
      memory_id: write.memoryId,
      recall_count: write.recallCount,
      success_count: write.successCount,
      failure_count: write.failureCount,
      avg_confidence: write.avgConfidence,
      last_recalled_at: write.lastRecalledAt,
      created_at: persisted.created_at.toISOString(),
      updated_at: new Date().toISOString()
    });
  }

  /** Unflushed stat ids the getStats call may add, limited to the requested ids and caller scope. */
  private pendingIdsInScope({ memory_id, memory_ids, owner_id, project_id }: GetMetaMemoryStatsParams): string[] {
    const requested = memory_ids && memory_ids.length > 0
      ? memory_ids
      : memory_id
        ? [memory_id]
        : Array.from(this.statsBuffer.keys());
    if (!owner_id && !project_id) {
      return requested;
    }
    const visible = selectIdsInScope(this.db, { owner_id, project_id }, requested);
    return requested.filter((id) => visible.has(id));
  }

  private buildGetStatsWhereClause(params: GetMetaMemoryStatsParams): {
    whereClause: string;
    queryParams: (string | number)[];
  } {
    const {
      memory_id,
      memory_ids,
      min_recall_count,
      min_confidence,
      owner_id,
      project_id
    } = params;
    const conditions: string[] = [];
    const queryParams: (string | number)[] = [];

    if (memory_id) {
      if (typeof memory_id !== 'string') {
        throw new Error('memory_id는 문자열이어야 합니다');
      }
      conditions.push('memory_id = ?');
      queryParams.push(memory_id);
    }

    if (memory_ids && memory_ids.length > 0) {
      if (!Array.isArray(memory_ids) || memory_ids.some(id => typeof id !== 'string')) {
        throw new Error('memory_ids는 문자열 배열이어야 합니다');
      }
      const placeholders = memory_ids.map(() => '?').join(', ');
      conditions.push(`memory_id IN (${placeholders})`);
      queryParams.push(...memory_ids);
    }

    if (min_recall_count !== undefined) {
      if (typeof min_recall_count !== 'number' || min_recall_count < 0) {
        throw new Error('min_recall_count는 0 이상의 숫자여야 합니다');
      }
      conditions.push('recall_count >= ?');
      queryParams.push(min_recall_count);
    }

    if (min_confidence !== undefined) {
      if (typeof min_confidence !== 'number' || min_confidence < 0 || min_confidence > 1) {
        throw new Error('min_confidence는 0 이상 1 이하의 숫자여야 합니다');
      }
      conditions.push('avg_confidence >= ?');
      queryParams.push(min_confidence);
    }

    // bound callers only: scope before LIMIT and COUNT, same predicate as selectIdsInScope
    if (owner_id) {
      conditions.push('memory_id IN (SELECT id FROM memory_item WHERE owner_id IS ? AND COALESCE(is_deleted, 0) = 0)');
      queryParams.push(owner_id);
    }
    if (project_id) {
      conditions.push('memory_id IN (SELECT id FROM memory_item WHERE project_id IS ? AND COALESCE(is_deleted, 0) = 0)');
      queryParams.push(project_id);
    }

    return {
      whereClause: conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '',
      queryParams
    };
  }

  private resolveTotalCount(
    whereClause: string,
    queryParams: (string | number)[],
    rowsLength: number,
    limit: number
  ): number {
    if (rowsLength < limit) {
      return rowsLength;
    }
    const countStmt = this.db.prepare(`
      SELECT COUNT(*) as count
      FROM meta_memory_stats
      ${whereClause}
    `);
    const countResult = countStmt.get(...queryParams) as { count: number };
    return countResult.count;
  }

  /**
   * 통계 조회 (필터링 지원)
   * 
   * @param params 필터링 파라미터
   * @returns 필터링된 통계 결과
   */
  async getStats(params: GetMetaMemoryStatsParams = {}): Promise<MetaMemoryStatsResult> {
    try {
      const {
        min_recall_count,
        min_confidence,
        limit = 100
      } = params;

      if (limit < 1 || limit > 1000) {
        logger.warn('MetaMemoryService: limit 값이 유효 범위를 벗어남', { limit });
        throw new Error('limit은 1 이상 1000 이하여야 합니다');
      }

      const { whereClause, queryParams } = this.buildGetStatsWhereClause(params);

      // 데이터 조회 (정렬: recall_count DESC, avg_confidence DESC)
      const dataStmt = this.db.prepare(`
        SELECT 
          memory_id,
          recall_count,
          success_count,
          failure_count,
          avg_confidence,
          last_recalled_at,
          created_at,
          updated_at
        FROM meta_memory_stats
        ${whereClause}
        ORDER BY recall_count DESC, avg_confidence DESC
        LIMIT ?
      `);

      const rows = dataStmt.all(...queryParams, limit) as MetaMemoryStatsRow[];
      const totalCount = this.resolveTotalCount(whereClause, queryParams, rows.length, limit);

      const items: MetaMemoryStats[] = rows.map(row =>
        this.overlayPendingWrite(row.memory_id, this.mapRowToMetaMemoryStats(row))
      );
      const seen = new Set(items.map(item => item.memory_id));
      const pendingIds = this.pendingIdsInScope(params);
      for (const pendingId of pendingIds) {
        if (seen.has(pendingId) || items.length >= limit) {
          continue;
        }
        if (!this.statsBuffer.has(pendingId)) {
          continue;
        }
        const overlaid = this.overlayPendingWrite(pendingId, this.emptyStats(pendingId));
        if (min_recall_count !== undefined && overlaid.recall_count < min_recall_count) {
          continue;
        }
        if (min_confidence !== undefined && overlaid.avg_confidence < min_confidence) {
          continue;
        }
        items.push(overlaid);
        seen.add(pendingId);
      }

      return {
        items,
        total_count: totalCount + (items.length - rows.length)
      };
    } catch (error) {
      logger.error('MetaMemoryService: 통계 조회 실패', {
        error: error instanceof Error ? error.message : String(error),
        params
      });
      // 에러 발생 시 빈 결과 반환 (서비스가 계속 동작하도록)
      return {
        items: [],
        total_count: 0
      };
    }
  }

  /**
   * 데이터베이스 row를 MetaMemoryStats로 매핑
   * 
   * @param row 데이터베이스 row
   * @returns MetaMemoryStats 객체
   */
  private mapRowToMetaMemoryStats(row: MetaMemoryStatsRow): MetaMemoryStats {
    const avgConfidence =
      typeof row.avg_confidence === 'number' && Number.isFinite(row.avg_confidence)
        ? row.avg_confidence
        : 0;
    return {
      memory_id: row.memory_id,
      recall_count: row.recall_count,
      success_count: row.success_count,
      failure_count: row.failure_count,
      avg_confidence: avgConfidence,
      last_recalled_at: row.last_recalled_at ? new Date(row.last_recalled_at) : undefined,
      created_at: new Date(row.created_at),
      updated_at: new Date(row.updated_at)
    };
  }


  /**
   * 데이터베이스에 통계 업데이트
   * 
   * @param writes 업데이트할 통계 배열
   */
  private async flushToDatabase(writes: MetaMemoryStatsWrite[]): Promise<void> {
    if (writes.length === 0) {
      return;
    }

    try {
      await DatabaseUtils.runTransaction(this.db, async () => {
        const stmt = this.db.prepare(`
          INSERT INTO meta_memory_stats (
            memory_id,
            recall_count,
            success_count,
            failure_count,
            avg_confidence,
            last_recalled_at,
            created_at,
            updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
          ON CONFLICT(memory_id) DO UPDATE SET
            recall_count = ?,
            success_count = ?,
            failure_count = ?,
            avg_confidence = ?,
            last_recalled_at = ?,
            updated_at = CURRENT_TIMESTAMP
        `);

        for (const write of writes) {
          // 입력 검증
          if (!write.memoryId || typeof write.memoryId !== 'string') {
            logger.warn('MetaMemoryService: 유효하지 않은 write 데이터', { write });
            continue;
          }

          // avg_confidence NOT NULL 제약을 위해 null/NaN 방어
          const avgConfidence =
            typeof write.avgConfidence === 'number' && Number.isFinite(write.avgConfidence)
              ? write.avgConfidence
              : 0;

          stmt.run(
            write.memoryId,
            write.recallCount,
            write.successCount,
            write.failureCount,
            avgConfidence,
            write.lastRecalledAt,
            // ON CONFLICT UPDATE 값들
            write.recallCount,
            write.successCount,
            write.failureCount,
            avgConfidence,
            write.lastRecalledAt
          );
        }
      });
    } catch (error) {
      logger.error('MetaMemoryService: 데이터베이스 업데이트 실패', {
        error: error instanceof Error ? error.message : String(error),
        writes_count: writes.length
      });
      throw error; // 상위로 전파하여 재시도 가능하도록
    }
  }

  /**
   * 리소스 정리
   */
  async destroy(): Promise<void> {
    try {
      // 남은 통계 버퍼 내용 flush
      await this.flushStats();
    } catch (error) {
      logger.error('MetaMemoryService: destroy 중 flush 실패', {
        error: error instanceof Error ? error.message : String(error)
      });
    }

    // 타이머 정리
    if (this.statsFlushTimer) {
      clearTimeout(this.statsFlushTimer);
      this.statsFlushTimer = null;
    }

  }
}
