/**
 * Wipe Memory Tool (#1094)
 * 보존 기간 정책과 영구 삭제(벡터 0 채움) 도구
 */

import { createHash } from 'crypto';
import { z } from 'zod';
import { BaseTool } from '../../../tools/base-tool.js';
import { callerMemoryScope } from '../../../tools/caller-scope.js';
import type { ToolContext, ToolResult } from '../../../tools/types.js';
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

    const scope = callerMemoryScope(context);
    const selectCandidates = (): string[] => {
      if (id) {
        if (!this.memoryRepo.findById(context.db, id, scope)) {
          throw new Error(`Memory with ID ${id} not found`);
        }
        return [id];
      }
      return retention_purge ? this.memoryRepo.findExpiredSoftDeleted(context.db, retention_days, scope) : [];
    };

    if (dry_run) {
      const candidates = selectCandidates();
      return this.createSuccessResult({
        dry_run: true,
        candidate_count: candidates.length,
        candidates,
        purged_count: 0,
        message: `Dry run completed: ${candidates.length} memories identified for wipe`,
      });
    }

    // 후보 고르기부터 감사 기록까지 한 트랜잭션이다. 고른 뒤 되살린 기억을 지우지 않고,
    // 딸린 행(임베딩과 벡터 색인, 관계, 링크, 태그, 피드백, FTS 등)은 memory_item 의 FK cascade 와 트리거가 지운다.
    // 어느 단계든 실패하면 모두 되돌리고 오류로 답한다. 다른 트랜잭션 안에서 불리면 SAVEPOINT 로 묶인다
    const { eradicated, auditHash } = context.db.transaction(() => {
      const candidateIds = selectCandidates();
      if (candidateIds.length === 0) return { eradicated: [] as string[], auditHash: null };
      // 지운 id 묶음의 요약값. 키가 없는 해시라 변조 방지는 audit_log 해시 체인이 맡는다
      const hash = createHash('sha256').update(candidateIds.slice().sort().join(',')).digest('hex');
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
          { reason: 'retention_wipe', policy: 'compliant-retention-wipe', metadata: { audit_hash: hash, zero_fill } },
          { force: true },
        );
        if (!removed) throw new Error(`Memory with ID ${memId} could not be wiped`);
      }
      new AuditHashChainService(context.db).append({
        actorId: context.agentId ?? 'admin',
        transport: 'http_admin',
        toolOrEndpoint: 'wipe_memory',
        action: 'delete',
        targetUri: `memento://wipe?count=${candidateIds.length}&hash=${hash}`,
        resultStatus: 'success',
        evidenceMode: 'metadata_only',
        requestSeen: true,
        responseSeen: true,
      });
      return { eradicated: candidateIds, auditHash: hash };
    }).immediate();

    if (eradicated.length === 0) {
      return this.createSuccessResult({
        dry_run: false,
        candidate_count: 0,
        purged_count: 0,
        message: 'No memories matched for wipe',
      });
    }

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
