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

const ZERO_FILL_DESCRIPTION =
  '지운 기억의 지금 본문, 태그, FTS 색인 용어, 벡터 바이트를 0 으로 덮는다. 응답 wal_checkpoint 가 complete 가 아니면 WAL 정리는 다음 TRUNCATE 체크포인트까지 남는다';
const VACUUM_DESCRIPTION = 'auto_vacuum=INCREMENTAL 인 DB 에서 빈 페이지를 파일에서 돌려준다. 그 밖의 DB 에서는 하는 일이 없다';

const WipeMemorySchema = z.object({
  id: z.string().optional().describe('완전 삭제할 단일 기억 ID'),
  dry_run: z.boolean().optional().default(false).describe('시뮬레이션 모드 (데이터 변경 없음)'),
  retention_purge: z.boolean().optional().default(false).describe('보존 기간이 지난 삭제 표시 기억 일괄 제거'),
  retention_days: z.number().optional().default(30).describe('보존 기간 (일)'),
  zero_fill: z.boolean().optional().default(true).describe(ZERO_FILL_DESCRIPTION),
  vacuum: z.boolean().optional().default(false).describe(VACUUM_DESCRIPTION),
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
            description: ZERO_FILL_DESCRIPTION,
            default: true,
          },
          vacuum: {
            type: 'boolean',
            description: VACUUM_DESCRIPTION,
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

    // zero_fill: 이 호출 동안만 secure_delete 를 켜 지운 행이 있던 바이트를 0 으로 쓴다(연결 설정은 끝나면 되돌린다)
    const previousSecureDelete = Number(context.db.pragma('secure_delete', { simple: true }));
    if (zero_fill) context.db.pragma('secure_delete = ON');
    let wiped: { eradicated: string[]; auditHash: string | null };
    try {
      wiped = this.wipeInTransaction(context, selectCandidates, zero_fill);
    } finally {
      // 2 는 FAST 다. 숫자 2 를 주면 ON 으로 읽혀 이름으로 되돌린다
      if (zero_fill) context.db.pragma(`secure_delete = ${previousSecureDelete === 2 ? 'FAST' : previousSecureDelete}`);
    }
    const { eradicated, auditHash } = wiped;

    if (eradicated.length === 0) {
      return this.createSuccessResult({
        dry_run: false,
        candidate_count: 0,
        purged_count: 0,
        message: 'No memories matched for wipe',
      });
    }

    const walCheckpoint = zero_fill ? this.checkpointWal(context) : 'skipped';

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
      wal_checkpoint: walCheckpoint,
      message: `Successfully wiped ${eradicated.length} memories`,
    });
  }

  /**
   * 옛 바이트가 남은 WAL 쪽을 DB 파일로 옮기고 WAL 을 비운다.
   * busy: 읽는 연결이 있어 못 비웠다. failed: 체크포인트가 오류를 냈다(지우기는 이미 커밋됐다).
   * skipped: 바깥 트랜잭션 안이거나 WAL 모드가 아니다
   */
  private checkpointWal(context: ToolContext): 'complete' | 'busy' | 'failed' | 'skipped' {
    if (context.db.inTransaction) return 'skipped';
    // TRUNCATE 는 읽는 연결을 busy_timeout 만큼 기다려 이벤트 루프를 막는다. 기다리지 않고 busy 로 답한다
    const previousBusyTimeout = Number(context.db.pragma('busy_timeout', { simple: true }));
    context.db.pragma('busy_timeout = 0');
    try {
      const [result] = context.db.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number; log: number }>;
      if (!result || result.log === -1) return 'skipped';
      return result.busy === 0 ? 'complete' : 'busy';
    } catch {
      return 'failed';
    } finally {
      context.db.pragma(`busy_timeout = ${previousBusyTimeout}`);
    }
  }

  private wipeInTransaction(
    context: ToolContext,
    selectCandidates: () => string[],
    zero_fill: boolean,
  ): { eradicated: string[]; auditHash: string | null } {
    // 후보 고르기부터 감사 기록까지 한 트랜잭션이다. 고른 뒤 되살린 기억을 지우지 않고,
    // 딸린 행(임베딩과 벡터 색인, 관계, 링크, 태그, 피드백, FTS 등)은 memory_item 의 FK cascade 와 트리거가 지운다.
    // 어느 단계든 실패하면 모두 되돌리고 오류로 답한다. 다른 트랜잭션 안에서 불리면 SAVEPOINT 로 묶인다
    return context.db.transaction(() => {
      const candidateIds = selectCandidates();
      if (candidateIds.length === 0) return { eradicated: [] as string[], auditHash: null };
      // 지운 id 묶음의 요약값. 키가 없는 해시라 변조 방지는 audit_log 해시 체인이 맡는다
      const hash = createHash('sha256').update(candidateIds.slice().sort().join(',')).digest('hex');
      // 기억이 된 승격 후보와 본문이 같아 그 기억을 병합 대상으로 가리키는 후보는 본문 사본을 들고 있다.
      // 두 FK 가 SET NULL 이라 cascade 로 지워지지 않는다. 행을 지우면 fingerprint 가 사라져 다음 요약이 같은 후보를
      // 다시 만들므로, 본문만 비우고 남은 pending 은 rejected 로 닫는다
      const now = new Date().toISOString();
      const blankPromotionCopy = context.db
        .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_memory_promotion_candidate'`)
        .get()
        ? context.db.prepare(
            `UPDATE agent_memory_promotion_candidate
                SET content = '',
                    rejection_reason = CASE WHEN status = 'pending' THEN 'memory_wiped' ELSE rejection_reason END,
                    reviewed_at = CASE WHEN status = 'pending' THEN ? ELSE reviewed_at END,
                    status = CASE WHEN status = 'pending' THEN 'rejected' ELSE status END,
                    updated_at = ?
              WHERE memory_id = ? OR merge_target_memory_id = ?`,
          )
        : null;
      for (const memId of candidateIds) {
        blankPromotionCopy?.run(now, now, memId, memId);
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
      // FTS5 의 행 삭제는 용어를 색인 조각에 남기므로, 조각을 합쳐 지운 기억의 용어를 없앤다
      if (zero_fill) context.db.prepare(`INSERT INTO memory_item_fts(memory_item_fts) VALUES('optimize')`).run();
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
  }
}
