/**
 * Wipe Memory Tool (#1094)
 * 보존 기간 정책과 영구 삭제(벡터 0 채움) 도구
 */

import { ToolScopeForbiddenError } from '../../../shared/errors/tool-scope-forbidden-error.js';
import { createHash } from 'crypto';
import { z } from 'zod';
import { BaseTool } from '../../../tools/base-tool.js';
import { callerMemoryScope, callerRecordOwnerId } from '../../../tools/caller-scope.js';
import type { ToolContext, ToolResult } from '../../../tools/types.js';
import { mementoConfig } from '../../../shared/config/index.js';
import { AuditHashChainService } from '../../telemetry/index.js';
import { hardDeleteMemoryItem } from '../../forgetting/index.js';
import { comparablePromotionContent } from '../../../shared/utils/promotion-content-normalize.js';
import { logger } from '../../../shared/utils/logger.js';
import { withSecureDelete } from '../../../shared/utils/secure-delete-section.js';
import { countStoredRowsOf, hasStoreTable } from '../attachment/attachment-store-rows.js';
import { MemoryNotFoundError } from '../services/memory-neighbor-service.js';
import { MemoryItemRepository, type MemoryItemEntity } from '../repositories/memory-item-repository.js';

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
      throw new ToolScopeForbiddenError('wipe_memory tool is disabled by configuration (MEMENTO_WIPE_MEMORY_ENABLED=false)');
    }

    const parsed = WipeMemorySchema.parse(params ?? {});
    const { id, dry_run, retention_purge, retention_days, zero_fill, vacuum } = parsed;

    const scope = callerMemoryScope(context);
    const selectCandidates = (): string[] => {
      if (id) {
        if (!this.memoryRepo.findById(context.db, id, scope)) {
          throw new MemoryNotFoundError(id, `Memory with ID ${id} not found`);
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
    const wipe = () => this.wipeInTransaction(context, selectCandidates, zero_fill);
    const { eradicated, auditHash } = zero_fill ? withSecureDelete(context.db, wipe) : wipe();

    if (eradicated.length === 0) {
      return this.createSuccessResult({
        dry_run: false,
        candidate_count: 0,
        purged_count: 0,
        message: 'No memories matched for wipe',
      });
    }

    const countCopies = () => (hasStoreTable(context.db) ? countStoredRowsOf(context.db, eradicated) : 0);
    const copiesBefore = countCopies();
    await this.cleanupAttachments(context);
    // 정리가 받는 폴더를 기다리는 사이 종료가 DB 를 닫기도 한다. 지우기는 이미 커밋됐으니 아는 만큼 답한다 (#2153)
    const copiesLeft = context.db.open ? countCopies() : copiesBefore;
    const walCheckpoint = zero_fill && context.db.open ? this.checkpointWal(context) : 'skipped';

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
      ...(copiesLeft > 0 ? { attachment_copies_left: copiesLeft } : {}),
      message: `Successfully wiped ${eradicated.length} memories${copiesLeft > 0 ? `. 첨부 복사본 ${copiesLeft}개는 아직 지우지 못했습니다. 10분마다 도는 정리가 다시 지웁니다. 계속 남으면 서버 로그의 attachment_store 경고를 보십시오` : ''}`,
    });
  }

  /**
   * 지운 기억의 첨부 작업(받아쓰기, 그림 설명) 자식을 끝내고 사본, 작업 폴더, 취소 행, 복사본을 지운다(spec 7절, 10.6, 19.5, 21.3). 기능이 꺼진 설치에서도 돈다.
   * 그 소리의 sha256 행은 영구 삭제 트리거가 secure_delete 구간 안에서 이미 지웠다. 바깥 트랜잭션 안이면 다음 정리에 맡긴다
   */
  private async cleanupAttachments(context: ToolContext): Promise<void> {
    if (context.db.inTransaction) return;
    const cleanups = [
      ['받아쓰기', async () => (await import('../attachment/attachment-transcription-cleanup.js')).runTranscriptionCleanup],
      ['그림 설명', async () => (await import('../attachment/attachment-description-kind.js')).runDescriptionCleanup],
      ['복사본', async () => (await import('../attachment/attachment-store-purge.js')).runAttachmentPurge],
    ] as const;
    for (const [label, load] of cleanups) {
      try {
        await (await load())(context.db);
      } catch (error) {
        logger.warn(`wipe_memory 뒤 ${label} 정리 실패(다음 기동이나 정리에서 다시 한다)`, { error: error instanceof Error ? error.name : 'unknown' });
      }
    }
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

  /**
   * 지울 기억의 본문 사본을 든 승격 후보의 본문을 비우고, pending 이면 rejected 로 닫는 함수를 돌려준다. 대상은
   * - 그 기억이 된 후보(memory_id)와 그 기억을 병합 대상으로 가리키는 후보(merge_target_memory_id)
   * - 그 기억과 범위(종류, owner, project, process)가 같은 세션의 후보 중 정규화한 본문이 그 기억의 지금 본문이나
   *   위 후보의 본문과 같은 후보. 단 다른 기억이 된 approved 후보는 그 기억의 사본이라 건드리지 않는다
   * 행과 fingerprint 는 남긴다(지우면 다음 요약이 같은 후보를 다시 만든다). 범위마다 후보를 한 번만 읽는다
   */
  private promotionCopyBlanker(context: ToolContext, now: string): (memId: string) => void {
    const db = context.db;
    const readLinked = db.prepare(
      `SELECT content FROM agent_memory_promotion_candidate WHERE (memory_id = ? OR merge_target_memory_id = ?) AND content != ''`,
    );
    const readScoped = db.prepare(
      `SELECT c.id, c.content FROM agent_memory_promotion_candidate c
         JOIN agent_session s ON s.id = c.session_id
        WHERE c.content != '' AND c.target_type = ?
          AND s.owner_id IS ? AND s.project_id IS ? AND s.process_id IS ?
          AND NOT (c.status = 'approved' AND c.memory_id IS NOT NULL)`,
    );
    const blank = db.prepare(
      `UPDATE agent_memory_promotion_candidate
          SET content = '',
              rejection_reason = CASE WHEN status = 'pending' THEN 'memory_wiped' ELSE rejection_reason END,
              reviewed_at = CASE WHEN status = 'pending' THEN ? ELSE reviewed_at END,
              status = CASE WHEN status = 'pending' THEN 'rejected' ELSE status END,
              updated_at = ?
        WHERE memory_id = ? OR merge_target_memory_id = ? OR id IN (SELECT value FROM json_each(?))`,
    );
    const scopedByKey = new Map<string, Array<{ id: string; text: string }>>();
    return (memId) => {
      // findById 는 행 전체를 돌려준다. process_id 는 엔티티 타입에 없는 열이다
      const memory = this.memoryRepo.findById(db, memId) as (MemoryItemEntity & { process_id?: string | null }) | null;
      let sameText: string[] = [];
      if (memory) {
        const texts = new Set([memory.content, ...(readLinked.all(memId, memId) as Array<{ content: string }>).map((r) => r.content)]
          .map(comparablePromotionContent));
        texts.delete('');
        const scope = [memory.type, memory.owner_id ?? null, memory.project_id ?? null, memory.process_id ?? null] as const;
        const key = JSON.stringify(scope);
        let scoped = scopedByKey.get(key);
        if (!scoped) {
          scoped = (readScoped.all(...scope) as Array<{ id: string; content: string }>)
            .map((c) => ({ id: c.id, text: comparablePromotionContent(c.content) }));
          scopedByKey.set(key, scoped);
        }
        sameText = scoped.filter((c) => texts.has(c.text)).map((c) => c.id);
      }
      blank.run(now, now, memId, memId, JSON.stringify(sameText));
    };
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
      const now = new Date().toISOString();
      const blankPromotionCopies = context.db
        .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_memory_promotion_candidate'`)
        .get()
        ? this.promotionCopyBlanker(context, now)
        : null;
      const zeroEmbedding = context.db.prepare('UPDATE memory_embedding SET embedding = zeroblob(length(embedding)) WHERE memory_id = ?');
      for (const memId of candidateIds) {
        blankPromotionCopies?.(memId);
        if (zero_fill) zeroEmbedding.run(memId);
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
        // 묶인 호출은 묶인 범위의 owner 만 적는다(agent 헤더는 묶이지 않은 호출에만 쓴다)
        actorId: callerRecordOwnerId(context, undefined, context.agentId) ?? 'admin',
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
