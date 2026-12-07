import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import type { SupersedeVerdict } from './supersede-judge.js';
import { SUPERSEDE_AUTO_APPLY_PAIR_SQL } from '../repositories/memory-item-repository.js';

export interface SupersedeCandidateInsert {
  oldMemoryId: string;
  newMemoryId: string;
  ownerId: string | null;
  projectId: string | null;
  privacyScope: string;
  memoryType: string;
  verdict: SupersedeVerdict;
  rationale: string;
  evidenceQuote: string | null;
  oldEvidenceQuote: string | null;
  oldContentSha256: string;
  newContentSha256: string;
  provider: string;
  model: string;
  promptVersion: string;
  inputHash: string;
  llmLogicalRequestId: string | null;
}

export interface SupersedeCandidateRow {
  id: string;
  oldMemoryId: string;
  newMemoryId: string;
  ownerId: string | null;
  projectId: string | null;
  privacyScope: string;
  memoryType: string;
  verdict: SupersedeVerdict;
  evidenceQuote: string | null;
  oldEvidenceQuote: string | null;
  oldContentSha256: string;
  newContentSha256: string;
  dismissedAt: string | null;
}

export interface SupersedeEventInsert {
  action: 'applied' | 'restored' | 'dismissed' | 'kept';
  oldMemoryId: string;
  newMemoryId: string;
  candidateId: string | null;
  actor: string;
  reason: string | null;
  oldContentSha256: string;
  newContentSha256: string | null;
}

/** 판정 실패를 세는 단위. input_hash 는 판정 이력과 같은 값(프롬프트 판, 제공자, 모델, 두 기억 본문) (#1939). */
export interface JudgeFailureKey {
  oldMemoryId: string;
  newMemoryId: string;
  inputHash: string;
}

/** memory_supersede_candidate, memory_supersede_event, memory_supersede_judge_failure 를 다룬다. memory_item 질의는 memory-item-repository 에 둔다. */
export class SupersedeCandidateRepository {
  constructor(private readonly db: Database.Database) {}

  /**
   * 본문(sha256)과 새 기억의 범위(owner, project, privacy, type)가 같은 쌍의 판정 행이 있으면 true.
   * provider/model/prompt 는 보지 않는다. 범위가 바뀌면 검토 목록 필터가 옛 행을 못 찾으니 다시 판정한다.
   */
  hasJudgedPair(pair: {
    oldMemoryId: string;
    newMemoryId: string;
    oldContentSha256: string;
    newContentSha256: string;
    ownerId: string | null;
    projectId: string | null;
    privacyScope: string;
    memoryType: string;
  }): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM memory_supersede_candidate
           WHERE old_memory_id = @oldMemoryId AND new_memory_id = @newMemoryId
             AND old_content_sha256 = @oldContentSha256 AND new_content_sha256 = @newContentSha256
             AND owner_id IS @ownerId AND project_id IS @projectId
             AND privacy_scope = @privacyScope AND memory_type = @memoryType`,
        )
        .get(pair) !== undefined
    );
  }

  /** 거절은 그 내용(sha256)에 묶인다. 내용이 같으면 provider/model/prompt 만 바뀌어도 다시 묻지 않는다. */
  hasDismissedPair(
    oldMemoryId: string,
    newMemoryId: string,
    oldContentSha256: string,
    newContentSha256: string,
  ): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM memory_supersede_candidate
           WHERE old_memory_id = ? AND new_memory_id = ?
             AND old_content_sha256 = ? AND new_content_sha256 = ?
             AND dismissed_at IS NOT NULL`,
        )
        .get(oldMemoryId, newMemoryId, oldContentSha256, newContentSha256) !== undefined
    );
  }

  /** #1939: 같은 입력으로 응답을 못 읽은 횟수. */
  judgeFailureCount(key: JudgeFailureKey): number {
    const row = this.db
      .prepare(
        `SELECT failure_count AS n FROM memory_supersede_judge_failure
         WHERE old_memory_id = ? AND new_memory_id = ? AND input_hash = ?`,
      )
      .get(key.oldMemoryId, key.newMemoryId, key.inputHash) as { n: number } | undefined;
    return row?.n ?? 0;
  }

  /**
   * #1939: 응답을 못 읽은 실패를 한 번 더 센다.
   * ponytail: 본문이나 모델이 바뀐 옛 입력의 행은 기억이 지워질 때(CASCADE)까지 남는다. 하루 판정 상한(기본 20)만큼만 생겨 작다. 커지면 last_failed_at 으로 정리한다.
   */
  recordJudgeFailure(key: JudgeFailureKey, reason: string): void {
    this.db
      .prepare(
        `INSERT INTO memory_supersede_judge_failure (
           old_memory_id, new_memory_id, input_hash, failure_count, last_reason, last_failed_at
         ) VALUES (?, ?, ?, 1, ?, ?)
         ON CONFLICT (old_memory_id, new_memory_id, input_hash)
         DO UPDATE SET failure_count = failure_count + 1, last_reason = excluded.last_reason, last_failed_at = excluded.last_failed_at`,
      )
      .run(key.oldMemoryId, key.newMemoryId, key.inputHash, reason, new Date().toISOString());
  }

  /** 같은 input_hash 가 이미 있으면 아무것도 쓰지 않는다. */
  insertCandidate(candidate: SupersedeCandidateInsert): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO memory_supersede_candidate (
          id, old_memory_id, new_memory_id, owner_id, project_id, privacy_scope, memory_type,
          verdict, rationale, evidence_quote, old_evidence_quote, old_content_sha256, new_content_sha256,
          provider, model, prompt_version, input_hash, llm_logical_request_id, created_at
        ) VALUES (
          @id, @oldMemoryId, @newMemoryId, @ownerId, @projectId, @privacyScope, @memoryType,
          @verdict, @rationale, @evidenceQuote, @oldEvidenceQuote, @oldContentSha256, @newContentSha256,
          @provider, @model, @promptVersion, @inputHash, @llmLogicalRequestId, @createdAt
        )`,
      )
      .run({ ...candidate, id: randomUUID(), createdAt: new Date().toISOString() });
  }

  findCandidateById(id: string): SupersedeCandidateRow | undefined {
    return this.db
      .prepare(
        `SELECT id, old_memory_id AS oldMemoryId, new_memory_id AS newMemoryId, owner_id AS ownerId,
                project_id AS projectId, privacy_scope AS privacyScope, memory_type AS memoryType, verdict,
                evidence_quote AS evidenceQuote, old_evidence_quote AS oldEvidenceQuote, old_content_sha256 AS oldContentSha256, new_content_sha256 AS newContentSha256,
                dismissed_at AS dismissedAt
         FROM memory_supersede_candidate WHERE id = ?`,
      )
      .get(id) as SupersedeCandidateRow | undefined;
  }

  /** 이 쌍을 적용한 사건이 한 번이라도 있으면 true. 복원했어도 true 라서 사람이 되돌린 쌍을 자동으로 다시 적용하지 않는다. */
  hasAppliedEventForPair(oldMemoryId: string, newMemoryId: string): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM memory_supersede_event
           WHERE action = 'applied' AND old_memory_id = ? AND new_memory_id = ?`,
        )
        .get(oldMemoryId, newMemoryId) !== undefined
    );
  }

  /**
   * 고친 판정기로 다시 판정할 옛 판정(#1943). 표시가 있고, 기각되지 않았고, 같은 쌍에 더 나중 판정이 없는 행.
   * 다시 판정한 새 행이 생기면 더는 고르지 않는다.
   * autoApply 를 주면(자동 적용이 켜진 때) 지금 판이 아닌 프롬프트가 낸 미적용 확정 중 자동 적용이 건드릴 쌍도
   * 다시 판정한다 (#1982). 판정할 수 없는 행이 예산 자리를 차지하지
   * 않게 개수는 호출부가 센다.
   */
  listRejudgeRequested(promptVersion: string, autoApply: { includeEpisodic: boolean } | null | undefined): Array<{
    id: string;
    oldMemoryId: string;
    newMemoryId: string;
    oldContentSha256: string;
    newContentSha256: string;
  }> {
    return this.db
      .prepare(
        `SELECT c.id, c.old_memory_id AS oldMemoryId, c.new_memory_id AS newMemoryId,
                c.old_content_sha256 AS oldContentSha256, c.new_content_sha256 AS newContentSha256
         FROM memory_supersede_candidate c
         WHERE c.dismissed_at IS NULL
           AND (c.rejudge_requested_at IS NOT NULL OR (
             @oldVersions = 1 AND c.verdict = 'confirmed' AND c.prompt_version != @promptVersion
             AND NOT EXISTS (
               SELECT 1 FROM memory_supersede_candidate same
               WHERE same.old_memory_id = c.old_memory_id AND same.new_memory_id = c.new_memory_id
                 AND same.old_content_sha256 = c.old_content_sha256 AND same.new_content_sha256 = c.new_content_sha256
                 AND same.prompt_version = @promptVersion
             )
             AND EXISTS (
               SELECT 1 FROM memory_item o, memory_item n
               WHERE o.id = c.old_memory_id AND n.id = c.new_memory_id AND ${SUPERSEDE_AUTO_APPLY_PAIR_SQL}
             )
           ))
           AND NOT EXISTS (
             SELECT 1 FROM memory_supersede_candidate later
             WHERE later.old_memory_id = c.old_memory_id AND later.new_memory_id = c.new_memory_id
               AND (later.created_at > c.created_at OR (later.created_at = c.created_at AND later.id > c.id))
           )
         ORDER BY c.created_at DESC, c.id`,
      )
      .all({ promptVersion, oldVersions: autoApply ? 1 : 0, includeEpisodic: autoApply?.includeEpisodic ? 1 : 0 }) as Array<{
      id: string;
      oldMemoryId: string;
      newMemoryId: string;
      oldContentSha256: string;
      newContentSha256: string;
    }>;
  }

  /** 본문이 바뀌었거나 기억이 사라져 다시 판정할 수 없는 옛 판정의 표시를 지운다. 바뀐 본문은 새 스캔이 판정한다. */
  clearRejudgeRequest(candidateId: string): void {
    this.db.prepare('UPDATE memory_supersede_candidate SET rejudge_requested_at = NULL WHERE id = ?').run(candidateId);
  }

  /**
   * 사람이 이 쌍을 지금 두 본문 그대로 「숨김 유지」로 처리한 적이 있으면 true (#1943).
   * 후보 id 가 아니라 쌍과 두 본문 해시에 묶는다. 본문이 바뀌면 그 결정은 효력을 잃는다.
   */
  hasKeptEvent(oldMemoryId: string, newMemoryId: string, oldContentSha256: string, newContentSha256: string): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM memory_supersede_event
           WHERE action = 'kept' AND old_memory_id = ? AND new_memory_id = ?
             AND old_content_sha256 = ? AND new_content_sha256 = ?`,
        )
        .get(oldMemoryId, newMemoryId, oldContentSha256, newContentSha256) !== undefined
    );
  }

  /** 같은 쌍에 이 행보다 나중 판정이 있으면 true. 목록의 최신 판정 규칙과 같다(같은 시각이면 id 로 가림). */
  hasLaterJudgment(candidateId: string, oldMemoryId: string, newMemoryId: string): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM memory_supersede_candidate later, memory_supersede_candidate c
           WHERE c.id = @candidateId AND later.old_memory_id = @oldMemoryId AND later.new_memory_id = @newMemoryId
             AND (later.created_at > c.created_at OR (later.created_at = c.created_at AND later.id > c.id))`,
        )
        .get({ candidateId, oldMemoryId, newMemoryId }) !== undefined
    );
  }

  markDismissed(candidateId: string, dismissedAt: string): boolean {
    const info = this.db
      .prepare(
        `UPDATE memory_supersede_candidate SET dismissed_at = @dismissedAt
         WHERE id = @candidateId AND dismissed_at IS NULL`,
      )
      .run({ candidateId, dismissedAt });
    return info.changes === 1;
  }

  insertEvent(event: SupersedeEventInsert): string {
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO memory_supersede_event (
          id, action, old_memory_id, new_memory_id, candidate_id, actor, reason,
          old_content_sha256, new_content_sha256, created_at
        ) VALUES (
          @id, @action, @oldMemoryId, @newMemoryId, @candidateId, @actor, @reason,
          @oldContentSha256, @newContentSha256, @createdAt
        )`,
      )
      .run({ ...event, id, createdAt: new Date().toISOString() });
    return id;
  }
}
