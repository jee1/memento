/**
 * Pin Tool - 기억 고정 도구
 * 중요한 기억을 고정하여 삭제로부터 보호
 */

import { clientSafeReason } from '../../../shared/errors/caller-error.js';
import { MemoryNotFoundError } from '../../../shared/errors/memory-not-found-error.js';
import { ToolInputValidationError } from '../../../shared/errors/tool-input-validation-error.js';
import { z } from 'zod';
import { BaseTool } from '../../../tools/base-tool.js';
import type { ToolContext, ToolResult } from '../../../tools/types.js';
import { CommonSchemas } from '../../../tools/types.js';
import { callerScopeClause } from '../../../tools/caller-scope.js';
import { MEMORY_ID_PATTERN } from '../../../shared/validation/memory-id.js';
import { DatabaseUtils } from '../../../shared/utils/database.js';
import { PIIMasker } from '../../../shared/utils/pii-masker.js';
import { logger } from '../../../shared/utils/logger.js';

const PinSchema = z.object({
  id: CommonSchemas.MemoryId.optional(),
  reason: z.string().optional().describe('고정 사유'),
  priority: z.number().min(1).max(5).optional().describe('우선순위 (1-5)'),
  batch: z.array(z.string()).optional().describe('배치 고정할 ID 목록')
}).refine((data) => data.id || data.batch, {
  message: "id 또는 batch 중 하나는 필수입니다"
});

type MemoryPinRow = {
  id: string;
  content?: string;
  type?: string;
  importance?: number;
  created_at?: string;
  last_accessed?: string | null;
  pinned?: boolean | number;
  is_deleted?: boolean | number;
};

type PinStats = Record<string, unknown> & {
  recent_pins: unknown[];
};

export class PinTool extends BaseTool {
  constructor() {
    super(
      'pin',
      '기억을 고정합니다',
      {
        type: 'object',
        properties: {
          id: { 
            type: 'string', 
            description: '고정할 기억의 ID (배치 고정시 무시됨)',
            pattern: MEMORY_ID_PATTERN
          },
          reason: {
            type: 'string',
            description: '고정 사유',
            maxLength: 500
          },
          priority: {
            type: 'number',
            minimum: 1,
            maximum: 5,
            description: '우선순위 (1-5)',
            default: 3
          },
          batch: {
            type: 'array',
            items: { 
              type: 'string',
              pattern: MEMORY_ID_PATTERN
            },
            description: '배치 고정할 ID 목록',
            maxItems: 100
          }
        },
        required: ['id']
      }
    );
  }

  async handle(params: unknown, context: ToolContext): Promise<ToolResult> {
    const { id, reason, priority = 3, batch } = PinSchema.parse(params);
    
    // 데이터베이스 연결 확인
    this.validateDatabase(context);
    
    // 배치 고정 처리
    if (batch && batch.length > 0) {
      return await this.handleBatchPin(batch, reason, priority, context);
    }
    
    // 단일 고정 처리
    if (!id) {
      throw new ToolInputValidationError('기억 ID가 필요합니다');
    }
    return await this.handleSinglePin(id, reason, priority, context);
  }

  /**
   * 단일 기억 고정
   */
  private async handleSinglePin(
    id: string, 
    reason: string | undefined, 
    priority: number, 
    context: ToolContext
  ): Promise<ToolResult> {
    try {
      // 기억 존재 확인
      const memory = await this.getMemoryById(id, context);
      if (!memory) {
        throw new MemoryNotFoundError(id, `Memory with ID ${id} not found`);
      }

      // #1752: 삭제된 기억에 핀을 걸면 유예 뒤 정리(핀 제외)가 영원히 건너뛴다
      if (Number(memory.is_deleted) === 1) {
        throw new ToolInputValidationError(`Memory with ID ${id} is deleted and cannot be pinned`);
      }
      
      // 이미 고정된 기억 확인
      if (memory.pinned) {
        return this.createSuccessResult({
          memory_id: id,
          message: `기억이 이미 고정되어 있습니다: ${id}`,
          already_pinned: true
        });
      }
      
      // 고정 로그 기록
      await this.logPinAction(id, reason, priority, context);
      
      // 트랜잭션으로 고정 실행
      await DatabaseUtils.runTransaction(context.db, async () => {
        const result = await DatabaseUtils.run(
          context.db, 
          'UPDATE memory_item SET pinned = TRUE WHERE id = ? AND COALESCE(is_deleted, 0) = 0', 
          [id]
        );
        
        if (result.changes === 0) {
          throw new MemoryNotFoundError(id, `Memory with ID ${id} not found`);
        }
        
        return result;
      });
      
      return this.createSuccessResult({
        memory_id: id,
        message: `기억이 고정되었습니다: ${id}`,
        reason: reason || 'No reason provided',
        priority,
        pinned_at: new Date().toISOString()
      });
      
    } catch (error) {
      // 데이터베이스 락 문제 처리
      if (getErrorCode(error) === 'SQLITE_BUSY') {
        await this.handleDatabaseLock(context);
      }
      throw error;
    }
  }

  /**
   * 배치 고정 처리
   */
  private async handleBatchPin(
    ids: string[], 
    reason: string | undefined, 
    priority: number, 
    context: ToolContext
  ): Promise<ToolResult> {
    const results = {
      successful: [] as string[],
      failed: [] as Array<{id: string, error: string}>,
      already_pinned: [] as string[],
      total: ids.length
    };

    const memoryById = await this.getMemoriesByIds(ids, context);
    for (const id of ids) {
      try {
        const memory = memoryById.get(id);
        if (!memory) {
          results.failed.push({ id, error: 'Memory not found' });
          continue;
        }

        if (memory.pinned) {
          results.already_pinned.push(id);
          continue;
        }

        await this.handleSinglePin(id, reason, priority, context);
        results.successful.push(id);
      } catch (error) {
        results.failed.push({
          id,
          error: clientSafeReason(error, 'Batch item failed', { tool: this.name, memory_id: id })
        });
      }
    }
    
    return this.createSuccessResult({
      batch_result: results,
      message: `배치 고정 완료: ${results.successful.length}/${results.total} 성공`,
      reason: reason || 'Batch pinning',
      priority
    });
  }

  /**
   * 기억 조회
   */
  private async getMemoryById(id: string, context: ToolContext): Promise<MemoryPinRow | undefined> {
    const ownerScope = callerScopeClause(context);
    return await DatabaseUtils.get(
      context.db,
      `SELECT * FROM memory_item WHERE id = ?${ownerScope.sql}`,
      [id, ...ownerScope.params]
    ) as MemoryPinRow | undefined;
  }

  /**
   * 여러 기억 일괄 조회 (N+1 완화)
   */
  private async getMemoriesByIds(ids: string[], context: ToolContext): Promise<Map<string, MemoryPinRow>> {
    if (ids.length === 0) return new Map();
    const ownerScope = callerScopeClause(context);
    const placeholders = ids.map(() => '?').join(',');
    const rows = await DatabaseUtils.all(
      context.db,
      `SELECT * FROM memory_item WHERE id IN (${placeholders})${ownerScope.sql}`,
      [...ids, ...ownerScope.params]
    ) as MemoryPinRow[];
    return new Map(rows.map((r) => [r.id, r]));
  }

  /**
   * 고정 로그 기록
   */
  private async logPinAction(
    id: string, 
    reason: string | undefined, 
    priority: number, 
    context: ToolContext
  ): Promise<void> {
    try {
      await DatabaseUtils.run(
        context.db,
        `INSERT INTO feedback_event (memory_id, event, score, comment, created_at) 
         VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)`,
        [id, 'helpful', priority, reason ?? null]
      );
    } catch (error) {
      const maskedError = error instanceof Error ? PIIMasker.maskError(error) : { message: String(error), name: 'Error' };
      logger.warn('고정 로그 기록 실패', {
        error: maskedError.message
      });
    }
  }

  /**
   * 고정된 기억 목록 조회
   */
  async getPinnedMemories(context: ToolContext, limit: number = 50): Promise<MemoryPinRow[]> {
    this.validateDatabase(context);
    
    return await DatabaseUtils.all(
      context.db,
      `SELECT id, content, type, importance, created_at, last_accessed 
       FROM memory_item 
       WHERE pinned = TRUE 
       ORDER BY importance DESC, created_at DESC 
       LIMIT ?`,
      [limit]
    ) as MemoryPinRow[];
  }

  /**
   * 고정 통계 조회
   */
  async getPinStats(context: ToolContext): Promise<PinStats> {
    this.validateDatabase(context);
    
    const stats = await DatabaseUtils.get(
      context.db,
      `SELECT 
         COUNT(*) as total_memories,
         COUNT(CASE WHEN pinned = TRUE THEN 1 END) as pinned_count,
         COUNT(CASE WHEN pinned = FALSE THEN 1 END) as unpinned_count,
         AVG(importance) as avg_importance
       FROM memory_item`
    );
    
    const recentPins = await DatabaseUtils.all(
      context.db,
      `SELECT memory_id, event, score, created_at 
       FROM feedback_event 
       WHERE event = 'pinned' 
       ORDER BY created_at DESC 
       LIMIT 10`
    );
    
    return {
      ...(stats != null && typeof stats === 'object' ? stats as Record<string, unknown> : {}),
      recent_pins: recentPins
    };
  }
}

function getErrorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error
    ? error.code
    : undefined;
}
