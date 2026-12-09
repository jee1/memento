/**
 * Wipe Memory Tool (#1094)
 * 보존 기간 정책과 영구 삭제(벡터 0 채움) 도구
 */

import { createHash } from 'crypto';
import { z } from 'zod';
import { BaseTool } from '../../../tools/base-tool.js';
import { callerMemoryScope } from '../../../tools/caller-scope.js';
import type { ToolContext, ToolResult } from '../../../tools/types.js';
import { DatabaseUtils } from '../../../shared/utils/database.js';
import { mementoConfig } from '../../../shared/config/index.js';
import { AuditHashChainService } from '../../telemetry/index.js';
import { hardDeleteMemoryItem } from '../../forgetting/index.js';
import { MemoryItemRepository } from '../repositories/memory-item-repository.js';

const WipeMemorySchema = z.object({
  id: z.string().optional().describe('완전 삭제할 단일 기억 ID'),
  dry_run: z.boolean().optional().default(false).describe('시뮬레이션 모드 (데이터 변경 없음)'),
  retention_purge: z.boolean().optional().default(false).describe('보존 기간이 지난 삭제 표시 기억 일괄 제거'),
  retention_days: z.number().optional().default(30).describe('보존 기간 (일)'),
  zero_fill: z.boolean().optional().default(true).describe('벡터 데이터 0 채움(zero-fill) 완전 삭제'),
  vacuum: z.boolean().optional().default(false).describe('삭제 후 데이터베이스 진공(vacuum) 실행'),
});

export class WipeMemoryTool extends BaseTool {
  private readonly memoryRepo = new MemoryItemRepository();

  constructor() {
    super(
      'wipe_memory',
      '기억 및 관련 벡터, 관계 데이터를 영구 삭제하고 감사 증적을 남깁니다',
      {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            description: '완전 삭제할 단일 기억 ID',
          },
          dry_run: {
            type: 'boolean',
            description: '시뮬레이션 모드 (데이터 변경 없음)',
            default: false,
          },
          retention_purge: {
            type: 'boolean',
            description: '보존 기간 만료 기억 일괄 영구 삭제',
            default: false,
          },
          retention_days: {
            type: 'number',
            description: '보존 기간 (일 단위)',
            default: 30,
          },
          zero_fill: {
            type: 'boolean',
            description: '벡터 테이블 0 채움 완전 파기',
            default: true,
          },
          vacuum: {
            type: 'boolean',
            description: '데이터베이스 vacuum 수행',
            default: false,
          },
        },
      },
    );
  }

  async handle(params: unknown, context: ToolContext): Promise<ToolResult> {
    if (!mementoConfig.wipeMemoryEnabled) {
      throw new Error('wipe_memory tool is disabled by configuration (MEMENTO_WIPE_MEMORY_ENABLED=false)');
    }

    const parsed = WipeMemorySchema.parse(params ?? {});
    const { id, dry_run, retention_purge, retention_days, zero_fill, vacuum } = parsed;

    const candidateIds: string[] = [];
    const scope = callerMemoryScope(context);

    if (id) {
      const memory = this.memoryRepo.findById(context.db, id, scope);
      if (!memory) {
        throw new Error(`Memory with ID ${id} not found`);
      }
      candidateIds.push(id);
    } else if (retention_purge) {
      const expired = this.memoryRepo.findExpiredSoftDeleted(context.db, retention_days, scope);
      candidateIds.push(...expired);
    }

    if (dry_run) {
      return this.createSuccessResult({
        dry_run: true,
        candidate_count: candidateIds.length,
        candidates: candidateIds,
        purged_count: 0,
        message: `Dry run completed: ${candidateIds.length} memories identified for wipe`,
      });
    }

    if (candidateIds.length === 0) {
      return this.createSuccessResult({
        dry_run: false,
        candidate_count: 0,
        purged_count: 0,
        message: 'No memories matched for wipe',
      });
    }

    // 지운 id 묶음의 요약값. 키가 없는 해시라 변조 방지는 audit_log 해시 체인이 맡는다
    const auditHash = createHash('sha256').update(candidateIds.slice().sort().join(',')).digest('hex');

    // 딸린 행(임베딩과 벡터 색인, 관계, 링크, 태그, 피드백, FTS 등)은 memory_item 의 FK cascade 와 트리거가 지운다.
    // 어느 단계든 실패하면 감사 기록까지 함께 되돌리고 오류로 답한다
    const eradicated = await DatabaseUtils.runTransaction(context.db, () => {
      const removedIds: string[] = [];
      for (const memId of candidateIds) {
        if (zero_fill) {
          context.db
            .prepare('UPDATE memory_embedding SET embedding = zeroblob(length(embedding)) WHERE memory_id = ?')
            .run(memId);
        }
        // #1752: 테이블 CHECK 가 받는 action 은 soft, hard, review, undelete 뿐이라 wipe 도 hard 로 남긴다
        const removed = hardDeleteMemoryItem(
          context.db,
          memId,
          { reason: 'retention_wipe', policy: 'compliant-retention-wipe', metadata: { audit_hash: auditHash, zero_fill } },
          { force: true },
        );
        if (removed) removedIds.push(memId);
      }
      new AuditHashChainService(context.db).append({
        actorId: context.agentId ?? 'admin',
        transport: 'http_admin',
        toolOrEndpoint: 'wipe_memory',
        action: 'delete',
        targetUri: `memento://wipe?count=${removedIds.length}&hash=${auditHash}`,
        resultStatus: 'success',
        evidenceMode: 'metadata_only',
        requestSeen: true,
        responseSeen: true,
      });
      return removedIds;
    });

    // vacuum 은 DB 전체 작업이라 묶인 호출자에게는 하지 않는다
    if (vacuum && Object.keys(scope).length === 0) {
      try {
        context.db.pragma('incremental_vacuum');
      } catch {
        // ignore
      }
    }

    return this.createSuccessResult({
      success: true,
      dry_run: false,
      purged_count: eradicated.length,
      audit_hash: auditHash,
      eradicated_ids: eradicated,
      message: `Successfully wiped ${eradicated.length} memories`,
    });
  }
}
