/**
 * #1551: 승인된 대체 후보를 memory_item.superseded_by 포인터로 적용하고, 명시적으로 복원한다.
 *
 * 같은 범위의 원자적 직접 교체만 다룬다. 사람이 후보 하나를 승인하거나(`auto` 없음),
 * 확정 판정에 근거 인용이 있는 후보를 자동으로 적용한다(`auto: true`, #1940).
 * 포인터 변경과 감사 사건은 한 트랜잭션에서 함께 커밋된다.
 */
import type Database from 'better-sqlite3';
import {
  compareAndClearSupersededBy,
  compareAndSetSupersededBy,
  findSupersedeApplyMemory,
  type SupersedeApplyMemoryRow,
} from '../repositories/memory-item-repository.js';
import { extractWords } from '../remember/remember-merge-judge.js';
import { SupersedeCandidateRepository, type SupersedeCandidateRow } from './supersede-candidate-repository.js';
import { sha256Hex, type SupersedeVerdict } from './supersede-judge.js';

/**
 * compatible 은 둘 다 참이라는 판정이라 대체로 적용하지 않는다. pending 은 승인이 곧 확인이다.
 * partial 은 옛 기억에 아직 참인 사실이 남는다는 판정이라 옛 기억을 숨기지 않는다 (#1943). 다만 판정이 틀리기도 해서
 * 사람이 잃을 사실을 보고 확인한 승인(`acceptLostFacts`)은 받는다 (#1983).
 */
const APPLICABLE_VERDICTS: ReadonlySet<SupersedeVerdict> = new Set(['confirmed', 'pending']);

/** 자동 적용 사건의 actor. 사람이 적용한 사건의 actor 는 `session:<해시>` 라서 접두사로 가른다. */
export const SUPERSEDE_AUTO_APPLY_ACTOR = 'auto:supersede-judge';
const AUTO_APPLY_REASON = '자동 적용: 확정 판정, 근거 인용이 옛 기억과 새 기억 본문에 있음';
/** 너무 짧은 인용은 본문에 우연히 들어 있을 수 있어 근거로 치지 않는다. */
export const AUTO_APPLY_MIN_QUOTE_CHARS = 8;
/**
 * 옛 글에서 인용 구간을 뺀 나머지 낱말 중 새 글에도 있는 비율의 하한 (#1943).
 * 나머지가 새 글에 없으면 옛 글에 아직 참인 다른 사실이 남는다(부분 대체). 확정 판정 12쌍에서
 * 통째 대체는 0.67, 0.71, 부분 대체와 진행 기록은 0.37 이하였다.
 */
const AUTO_APPLY_MIN_OUTSIDE_WORD_COVERAGE = 0.5;

/** 인용이 앞뒤 공백을 뺀 뒤 8자 이상이고 본문에 그대로 있으면 true. 자동 적용과 부분 대체 표시가 같이 쓴다. */
export function quoteInContent(quote: string | null, content: string): boolean {
  const trimmed = quote?.trim() ?? '';
  return trimmed.length >= AUTO_APPLY_MIN_QUOTE_CHARS && content.includes(trimmed);
}

/** 옛 글에서 인용을 뺀 나머지 낱말 중 새 글에 있는 비율. 나머지에 낱말이 없으면 1. */
function outsideQuoteWordCoverage(oldContent: string, oldQuote: string, newContent: string): number {
  const outside = extractWords(oldContent.replace(oldQuote, ' '));
  if (outside.size === 0) {
    return 1;
  }
  const inNew = extractWords(newContent);
  let kept = 0;
  for (const word of outside) {
    if (inNew.has(word)) {
      kept += 1;
    }
  }
  return kept / outside.size;
}

/** 사람이 승인하면 actor 가 필요하고, 자동 적용(`auto: true`)은 actor 와 사유가 정해져 있다. */
export type SupersedeApplyInput =
  | { candidateId: string; actor: string; reason?: string | null; acceptLostFacts?: boolean }
  | { candidateId: string; auto: true };

export type SupersedeApplyRejection =
  | 'candidate_not_found'
  | 'candidate_dismissed'
  | 'judged_again'
  | 'verdict_not_applicable'
  | 'memory_not_found'
  | 'memory_deleted'
  | 'scope_mismatch'
  | 'input_changed'
  | 'cycle'
  | 'already_superseded'
  | 'dangling_pointer'
  | 'evidence_missing'
  | 'old_facts_outside_quote'
  | 'previously_applied';

export type SupersedeApplyOutcome =
  | { kind: 'applied'; eventId: string }
  | { kind: 'already_applied' }
  | { kind: 'rejected'; reason: SupersedeApplyRejection };

export type SupersedeRestoreOutcome =
  | { kind: 'restored'; eventId: string }
  | { kind: 'rejected'; reason: 'memory_not_found' | 'not_superseded' | 'pointer_changed' };

function sameScope(candidate: SupersedeCandidateRow, memory: SupersedeApplyMemoryRow): boolean {
  return (
    memory.ownerId === candidate.ownerId &&
    memory.projectId === candidate.projectId &&
    memory.privacyScope === candidate.privacyScope &&
    memory.type === candidate.memoryType
  );
}

/** 새 기억에서 포인터를 따라가다 옛 기억에 닿으면 순환이다. 삭제된 target 의 포인터도 따라간다. */
function closesCycle(db: Database.Database, oldId: string, newId: string): boolean {
  const visited = new Set<string>();
  let cursor: string | null = newId;
  while (cursor !== null && !visited.has(cursor)) {
    if (cursor === oldId) {
      return true;
    }
    visited.add(cursor);
    cursor = findSupersedeApplyMemory(db, cursor)?.supersededBy ?? null;
  }
  return false;
}

function isAcceptedPartial(candidate: SupersedeCandidateRow, input: SupersedeApplyInput): boolean {
  return candidate.verdict === 'partial' && !('auto' in input) && input.acceptLostFacts === true;
}

/**
 * 열어 둔 화면에는 다시 판정하기 전의 행이 남아 있을 수 있어 사람 승인은 쌍의 최신 판정만 받는다 (#1992).
 * 자동 적용은 후보 조회가 최신 행만 고른다.
 */
function isStaleApproval(
  repository: SupersedeCandidateRepository,
  candidate: SupersedeCandidateRow,
  input: SupersedeApplyInput,
): boolean {
  return !('auto' in input) && repository.hasLaterJudgment(candidate.id, candidate.oldMemoryId, candidate.newMemoryId);
}

function applyInTransaction(
  db: Database.Database,
  repository: SupersedeCandidateRepository,
  input: SupersedeApplyInput,
): SupersedeApplyOutcome {
  const auto = 'auto' in input;
  const reject = (reason: SupersedeApplyRejection): SupersedeApplyOutcome => ({ kind: 'rejected', reason });
  const candidate = repository.findCandidateById(input.candidateId);
  if (!candidate) {
    return reject('candidate_not_found');
  }
  if (candidate.dismissedAt) {
    return reject('candidate_dismissed');
  }
  const acceptedPartial = isAcceptedPartial(candidate, input);
  if (!(APPLICABLE_VERDICTS.has(candidate.verdict) || acceptedPartial) || (auto && candidate.verdict !== 'confirmed')) {
    return reject('verdict_not_applicable');
  }
  const old = findSupersedeApplyMemory(db, candidate.oldMemoryId);
  const next = findSupersedeApplyMemory(db, candidate.newMemoryId);
  if (!old || !next) {
    return reject('memory_not_found');
  }
  if (old.isDeleted || next.isDeleted) {
    return reject('memory_deleted');
  }
  if (old.supersededBy === next.id) {
    return { kind: 'already_applied' };
  }
  if (isStaleApproval(repository, candidate, input)) {
    return reject('judged_again');
  }
  if (![old, next].every((memory) => sameScope(candidate, memory))) {
    return reject('scope_mismatch');
  }
  if (sha256Hex(old.content) !== candidate.oldContentSha256 || sha256Hex(next.content) !== candidate.newContentSha256) {
    return reject('input_changed');
  }
  if (auto) {
    // 인용은 판정 때 한 번 걸렀지만 적용 시점의 두 본문으로 다시 본다. 옛 쪽 인용이 없는 판정(#1943 전)은 적용하지 않는다.
    if (!quoteInContent(candidate.evidenceQuote, next.content) || !quoteInContent(candidate.oldEvidenceQuote, old.content)) {
      return reject('evidence_missing');
    }
    // 판정기가 확정이라 해도 옛 글의 나머지가 새 글에 없으면 숨길 때 아직 참인 사실을 잃는다.
    const coverage = outsideQuoteWordCoverage(old.content, candidate.oldEvidenceQuote!.trim(), next.content);
    if (coverage < AUTO_APPLY_MIN_OUTSIDE_WORD_COVERAGE) {
      return reject('old_facts_outside_quote');
    }
    if (repository.hasAppliedEventForPair(old.id, next.id)) {
      return reject('previously_applied');
    }
  }
  if (closesCycle(db, old.id, next.id)) {
    return reject('cycle');
  }
  if (old.supersededBy !== null) {
    const target = findSupersedeApplyMemory(db, old.supersededBy);
    // target 이 지워져 남은 포인터다. restore 로 먼저 정리해야 새 승인을 건다.
    return reject(!target || target.isDeleted ? 'dangling_pointer' : 'already_superseded');
  }
  if (!compareAndSetSupersededBy(db, old.id, next.id)) {
    return reject('already_superseded');
  }
  const event = {
    oldMemoryId: old.id,
    newMemoryId: next.id,
    candidateId: candidate.id,
    actor: auto ? SUPERSEDE_AUTO_APPLY_ACTOR : input.actor,
    reason: auto ? AUTO_APPLY_REASON : (input.reason ?? null),
    oldContentSha256: candidate.oldContentSha256,
    newContentSha256: candidate.newContentSha256,
  };
  const eventId = repository.insertEvent({ action: 'applied', ...event });
  if (acceptedPartial) {
    // 남기지 않으면 포인터가 산 partial 이라 곧바로 복원 검토에 뜬다.
    repository.insertEvent({ action: 'kept', ...event });
    // 사람이 이미 정한 쌍은 재판정 예산을 쓰지 않는다.
    repository.clearRejudgeRequest(candidate.id);
  }
  return { kind: 'applied', eventId };
}

export function applySupersedeCandidate(db: Database.Database, input: SupersedeApplyInput): SupersedeApplyOutcome {
  const repository = new SupersedeCandidateRepository(db);
  return db.transaction(() => applyInTransaction(db, repository, input)).immediate();
}

/**
 * 포인터가 기대한 target 일 때만 지운다. target 이 이미 지워져 남은 포인터도 이 경로로 정리한다.
 */
export function restoreSupersededMemory(
  db: Database.Database,
  input: { oldMemoryId: string; expectedNewMemoryId: string; actor: string; reason?: string | null },
): SupersedeRestoreOutcome {
  const repository = new SupersedeCandidateRepository(db);
  return db
    .transaction((): SupersedeRestoreOutcome => {
      const old = findSupersedeApplyMemory(db, input.oldMemoryId);
      if (!old) {
        return { kind: 'rejected', reason: 'memory_not_found' };
      }
      if (old.supersededBy === null) {
        return { kind: 'rejected', reason: 'not_superseded' };
      }
      if (!compareAndClearSupersededBy(db, old.id, input.expectedNewMemoryId)) {
        return { kind: 'rejected', reason: 'pointer_changed' };
      }
      const next = findSupersedeApplyMemory(db, input.expectedNewMemoryId);
      const eventId = repository.insertEvent({
        action: 'restored',
        oldMemoryId: old.id,
        newMemoryId: input.expectedNewMemoryId,
        candidateId: null,
        actor: input.actor,
        reason: input.reason?.trim() || null,
        oldContentSha256: sha256Hex(old.content),
        newContentSha256: next ? sha256Hex(next.content) : null,
      });
      return { kind: 'restored', eventId };
    })
    .immediate();
}

export type SupersedeKeepOutcome =
  | { kind: 'kept'; eventId: string }
  | { kind: 'rejected'; reason: 'candidate_not_found' | 'not_restore_review' | 'already_kept' };

/**
 * #1943: 복원 검토(포인터가 이 쌍에 살아 있는데 판정이 compatible 이나 partial)를 사람이 보고
 * 숨김을 유지하기로 한 것을 사유와 함께 남긴다. 기억과 포인터는 바꾸지 않는다. 결정은 쌍과 그때의 두 본문 해시에
 * 묶인다. 다시 판정해 새 후보 행이 생겨도 본문이 같으면 복원 검토로 뜨지 않고, 한 본문이라도 바뀌면 효력을 잃는다.
 */
export function keepSupersededMemory(
  db: Database.Database,
  input: { candidateId: string; actor: string; reason: string },
): SupersedeKeepOutcome {
  const repository = new SupersedeCandidateRepository(db);
  return db
    .transaction((): SupersedeKeepOutcome => {
      const candidate = repository.findCandidateById(input.candidateId);
      if (!candidate) {
        return { kind: 'rejected', reason: 'candidate_not_found' };
      }
      const old = findSupersedeApplyMemory(db, candidate.oldMemoryId);
      const next = findSupersedeApplyMemory(db, candidate.newMemoryId);
      // 목록의 복원 검토와 같은 조건: 같은 쌍의 최신 판정이고, 옛 기억이 살아 있는 새 기억에 실제로 숨어 있다.
      if (
        candidate.dismissedAt ||
        (candidate.verdict !== 'compatible' && candidate.verdict !== 'partial') ||
        !old || old.isDeleted || old.supersededBy !== candidate.newMemoryId ||
        !next || next.isDeleted ||
        repository.hasLaterJudgment(candidate.id, candidate.oldMemoryId, candidate.newMemoryId)
      ) {
        return { kind: 'rejected', reason: 'not_restore_review' };
      }
      if (repository.hasKeptEvent(candidate.oldMemoryId, candidate.newMemoryId, sha256Hex(old.content), sha256Hex(next.content))) {
        return { kind: 'rejected', reason: 'already_kept' };
      }
      const eventId = repository.insertEvent({
        action: 'kept',
        oldMemoryId: candidate.oldMemoryId,
        newMemoryId: candidate.newMemoryId,
        candidateId: candidate.id,
        actor: input.actor,
        reason: input.reason,
        oldContentSha256: sha256Hex(old.content),
        newContentSha256: sha256Hex(next.content),
      });
      return { kind: 'kept', eventId };
    })
    .immediate();
}

export type SupersedeDismissOutcome =
  | { kind: 'dismissed'; eventId: string }
  | { kind: 'rejected'; reason: 'candidate_not_found' | 'already_dismissed' | 'already_applied' };

export function dismissSupersedeCandidate(
  db: Database.Database,
  input: { candidateId: string; actor: string; reason?: string | null },
): SupersedeDismissOutcome {
  const repository = new SupersedeCandidateRepository(db);
  return db
    .transaction((): SupersedeDismissOutcome => {
      const candidate = repository.findCandidateById(input.candidateId);
      if (!candidate) {
        return { kind: 'rejected', reason: 'candidate_not_found' };
      }
      if (candidate.dismissedAt) {
        return { kind: 'rejected', reason: 'already_dismissed' };
      }
      const old = findSupersedeApplyMemory(db, candidate.oldMemoryId);
      if (old?.supersededBy === candidate.newMemoryId) {
        return { kind: 'rejected', reason: 'already_applied' };
      }
      const dismissedAt = new Date().toISOString();
      if (!repository.markDismissed(input.candidateId, dismissedAt)) {
        return { kind: 'rejected', reason: 'already_dismissed' };
      }
      const eventId = repository.insertEvent({
        action: 'dismissed',
        oldMemoryId: candidate.oldMemoryId,
        newMemoryId: candidate.newMemoryId,
        candidateId: candidate.id,
        actor: input.actor,
        reason: input.reason ?? null,
        oldContentSha256: candidate.oldContentSha256,
        newContentSha256: candidate.newContentSha256,
      });
      return { kind: 'dismissed', eventId };
    })
    .immediate();
}
