/**
 * #1548: 최근 기억마다 같은 범위의 옛 기억과 짝을 지어 대체 후보를 판정하고 기록한다.
 *
 * memory_item 은 읽기만 한다. 비활성화, 대체 포인터, 관계 추가는 하지 않는다.
 * 한도는 provider 의 429 로만 판단한다. 429 를 받으면 run 을 멈추고 남은 쌍은 다음 run 이 맡는다.
 */
import type Database from 'better-sqlite3';
import type { ChatLlmPort } from '../../../shared/services/chat-llm/chat-llm-port.js';
import { getLlmUsageLogicalContext, runWithLlmUsageLogicalContext } from '../../../shared/services/llm-usage/llm-usage-logical-context.js';
import { recordLlmUsageLogicalFinal } from '../../../shared/services/llm-usage/llm-usage-recorder.js';
import { attachmentTextMayLeave, type Outbound, splitOutbound } from '../../../shared/utils/attachment-egress.js';
import { cosineSimilarity } from '../../../shared/utils/vector-math.js';
import {
  findRecentSupersedeScopeMemories,
  findSupersedeApplyMemory,
  forEachSupersedeScopeMemory,
  getMemoryContentById,
  type SupersedeScopeMemoryRow,
  listSupersedeRejudgeRequested,
} from '../repositories/memory-item-repository.js';
import { mementoConfig } from '../../../shared/config/index.js';
import { createMergeJudge } from '../remember/remember-merge-judge.js';
import { lexicalOverlap, NEAR_DUP_VECTOR_LIMIT } from '../remember/remember-tool-near-duplicate.js';
import { SupersedeCandidateRepository, type JudgeFailureKey } from './supersede-candidate-repository.js';
import {
  SUPERSEDE_PROMPT_VERSION,
  computeSupersedeInputHash,
  judgeSupersedePair,
  sha256Hex,
  type ScopedMemory,
  type SupersedeVerdict,
} from './supersede-judge.js';
import { LOCAL_EMBEDDING_MODEL } from '../../../shared/config/embedding-models.js';
import { SUPERSEDE_DEFAULT_MAX_PAIRS } from '../../../shared/config/constants.js';

const SUPERSEDE_DEFAULT_LOOKBACK_DAYS = 7;
const TOP_OLD_PER_NEW = 3;
/** #1840: 제공자 장애(5xx, 시간 초과) 때 상한까지 같은 실패를 되풀이하지 않는다. 남은 쌍은 다음 스캔이 맡는다. */
const MAX_CONSECUTIVE_FAILURES = 3;
/** sleep consolidation 의 seed 유사도에서 출발한 탐색 신호다. 대체 판정이 맞다는 근거가 아니다. */
const MIN_COSINE = LOCAL_EMBEDDING_MODEL.memorySimilarity.supersedeCandidate;

export interface SupersedeScanOptions {
  lookbackDays?: number;
  /** run 하나의 판정 시도 수. 일일 상한이 아니다. */
  maxPairs?: number;
  runId: string;
  /** 자동 적용이 켜진 때만 준다. 없으면 옛 프롬프트 판의 확정을 다시 판정하지 않는다(#1982). */
  autoApply?: { includeEpisodic: boolean } | null;
}

export interface SupersedeScanSummary {
  status: 'completed' | 'deferred' | 'not_configured';
  pairsConsidered: number;
  judged: number;
  skippedDuplicate: number;
  /** 거절 당시와 같은 old/new 내용 해시인 쌍. */
  skippedDismissed: number;
  skippedNoEmbedding: number;
  failed: number;
  /** 옛 판정기 확정을 다시 판정하려고 부른 수 (#1943). judged 와 byVerdict 에도 들어간다. */
  rejudged: number;
  /** #1939: 만든 우선 쌍(같은 대상 후보) 수. */
  priorityPairs: number;
  /** #1939: 이번 실행에서 판정한 우선 쌍 수. */
  priorityJudged: number;
  /** #1939: 우선 쌍 몫(한 번 실행 상한의 절반)이 차서 다음 실행으로 넘긴 우선 쌍 수. */
  priorityCapped: number;
  /** #1939: 같은 입력으로 응답을 JUDGE_FAILURE_SKIP_AFTER 번 못 읽어 건너뛴 쌍 수. */
  skippedFailed: number;
  /** 첨부 글이라 판정에 보내지 않은 쌍 수 (#1937). 쌍을 짓기 전에 뺀 기억은 세지 않는다. */
  skippedWithheld: number;
  byVerdict: Record<SupersedeVerdict, number>;
}

/** 쌍을 짓고 나면 벡터는 쓰지 않으므로 쥐지 않는다. */
type PairMemory = Omit<SupersedeScopeMemoryRow, 'embedding'>;

/**
 * pair_failed: 전에도 응답을 못 읽은 쌍이 또 못 읽힌 낱개 실패. 그 쌍 탓이라 제공자 장애 차단기에 세지 않는다.
 * 처음 못 읽힌 쌍은 failed 로 세어, 형식이 깨진 응답만 오는 장애는 새 쌍들이 연달아 실패해 차단기가 잡는다.
 * 차단기가 걸린 run 의 되풀이 실패는 장애 탓일 수 있어 횟수를 올리지 않는다 (#1939).
 */
type JudgeStep = 'judged' | 'rate_limited' | 'failed' | 'pair_failed';
/** 같은 입력으로 응답을 이 횟수만큼 못 읽으면 그 쌍은 건너뛴다(본문이나 프롬프트 판이 바뀌면 다시 판정) (#1939). */
const JUDGE_FAILURE_SKIP_AFTER = 2;

interface CandidatePair {
  old: PairMemory;
  next: PairMemory;
  /** 저장 때 근접 중복 경고에 걸렸고 병합 판정이 거절한 쌍. 먼저 판정한다 (#1939). */
  priority: boolean;
}

export interface SameTargetThresholds {
  dedupThreshold: number;
  lexicalFloor: number;
  mergeFactFloor: number;
  mergeWordFloor: number;
}

/**
 * #1939: 저장 때 근접 중복 경고에 걸렸지만 병합 판정이 덮어쓰기를 거절한 쌍인가.
 * 받는 쌍은 같음이나 덧붙임이라 대체 판정 대상이 아니다. 거절한 쌍은 같은 대상의 값이 바뀐 후보다.
 */
function sameTargetCandidateJudge(
  nextText: string,
  thresholds: SameTargetThresholds,
): (oldText: string, similarity: number) => boolean {
  const mergeJudge = createMergeJudge(nextText, { factFloor: thresholds.mergeFactFloor, wordFloor: thresholds.mergeWordFloor });
  return (oldText, similarity) =>
    similarity >= thresholds.dedupThreshold &&
    lexicalOverlap(nextText, oldText) >= thresholds.lexicalFloor &&
    !mergeJudge(oldText).accept;
}

function toScoped(row: PairMemory, content: string): ScopedMemory {
  return {
    id: row.id,
    content,
    type: row.type,
    ownerId: row.ownerId,
    projectId: row.projectId,
    privacyScope: row.privacyScope,
    createdAt: row.createdAt,
  };
}

/** 범위가 같은 기억끼리만 짝을 짓는다. null 은 null 끼리만 같다. */
function groupKey(row: PairMemory): string {
  return JSON.stringify([row.ownerId, row.projectId, row.privacyScope, row.type, row.embeddingModel]);
}

/**
 * #1622: consolidation 요약은 에피소드에서 뽑아낸 파생물이라 사용자가 직접 남긴 기억을 대체할 근거가 못 된다.
 * 사용자 기억이 요약을 대체하는 쌍과 요약끼리의 쌍(다시 요약한 결과)은 그대로 판정한다.
 * 출처 미상의 옛 기억은 사용자 것인지 알 수 없어 막지 않는다.
 */
function canSupersede(old: PairMemory, next: PairMemory): boolean {
  return !(next.origin === 'consolidation' && old.origin === 'user');
}

/**
 * 최근 기억마다 같은 범위의 더 오래된 기억 중 유사도 상위 TOP_OLD_PER_NEW 개와 짝을 짓는다.
 * 옛 기억은 100행 묶음으로 훑으며 최근 기억별 상위 목록만 갱신해, 전체를 메모리에 올리지 않는다 (#1789).
 * 묶음 사이에 이벤트 루프를 내줘 한 번에 막히는 시간이 1.5초에서 28~45ms(낮은 부하, 쌍 약 2,400개) 로 줄었다 (#1957).
 * 같은 유사도는 훑은 순서가 앞선 쌍이 먼저다.
 *
 * #1939: 상위 NEAR_DUP_VECTOR_LIMIT 개까지 쥐고, 같은 대상 후보(sameTargetCandidateJudge)는 상위 3개 밖이어도 쌍으로 더한다.
 * 본문은 이 조건을 볼 때만 읽는다. 우선 쌍이 앞서고, 각 묶음 안의 순서는 새 기억 최신순, 유사도 높은 순이다.
 */
async function buildPairs(db: Database.Database, lookbackDays: number): Promise<{ pairs: CandidatePair[]; withoutEmbedding: number }> {
  const thresholds: SameTargetThresholds = {
    dedupThreshold: mementoConfig.rememberDedupThreshold,
    lexicalFloor: mementoConfig.rememberDedupLexicalFloor,
    mergeFactFloor: mementoConfig.rememberMergeFactFloor,
    mergeWordFloor: mementoConfig.rememberMergeWordFloor,
  };
  const minSimilarity = Math.min(MIN_COSINE, thresholds.dedupThreshold);
  // 첨부 기억은 쌍을 짓기 전에 빼서 상위 자리를 차지하지 않게 한다. 보내기 직전에 judgeOne 이 다시 본다 (#1937)
  const paired = (row: { holdsAttachment: boolean }): boolean => attachmentTextMayLeave() || !row.holdsAttachment;
  const recent = findRecentSupersedeScopeMemories(db, lookbackDays).filter(paired).sort((a, b) => b.createdJd - a.createdJd);
  const tops = recent.map(() => [] as Array<{ old: PairMemory; similarity: number }>);
  const recentByGroup = new Map<string, number[]>();
  recent.forEach((next, index) => {
    const key = groupKey(next);
    const indexes = recentByGroup.get(key);
    if (indexes) {
      indexes.push(index);
    } else {
      recentByGroup.set(key, [index]);
    }
  });

  const { withoutEmbedding } = await forEachSupersedeScopeMemory(db, ({ embedding, ...old }) => {
    if (!paired(old)) {
      return;
    }
    for (const index of recentByGroup.get(groupKey(old)) ?? []) {
      const next = recent[index]!;
      if (old.createdJd >= next.createdJd || !canSupersede(old, next)) {
        continue;
      }
      const similarity = cosineSimilarity(next.embedding, embedding);
      const top = tops[index]!;
      if (!(similarity >= minSimilarity) || (top.length === NEAR_DUP_VECTOR_LIMIT && similarity <= top[top.length - 1]!.similarity)) {
        continue;
      }
      let at = top.length;
      while (at > 0 && top[at - 1]!.similarity < similarity) {
        at -= 1;
      }
      top.splice(at, 0, { old, similarity });
      top.length = Math.min(top.length, NEAR_DUP_VECTOR_LIMIT);
    }
  });

  const priority: CandidatePair[] = [];
  const rest: CandidatePair[] = [];
  recent.forEach(({ embedding: _embedding, ...next }, index) => {
    const top = tops[index]!;
    const nextText = top.some(({ similarity }) => similarity >= thresholds.dedupThreshold) ? getMemoryContentById(db, next.id) : undefined;
    const isSameTarget = nextText === undefined ? null : sameTargetCandidateJudge(nextText, thresholds);
    top.forEach(({ old, similarity }, rank) => {
      const oldText = isSameTarget && similarity >= thresholds.dedupThreshold ? getMemoryContentById(db, old.id) : undefined;
      const isPriority = oldText !== undefined && isSameTarget!(oldText, similarity);
      if (isPriority) {
        priority.push({ old, next, priority: true });
      } else if (rank < TOP_OLD_PER_NEW && similarity >= MIN_COSINE) {
        rest.push({ old, next, priority: false });
      }
    });
  });
  return { pairs: [...priority, ...rest], withoutEmbedding };
}

export class SupersedeCandidateService {
  private readonly repository: SupersedeCandidateRepository;

  constructor(
    private readonly deps: {
      db: Database.Database;
      /** null 이면 LLM 을 호출하지 않는다. */
      port: ChatLlmPort | null;
      model: string | null;
    },
  ) {
    this.repository = new SupersedeCandidateRepository(deps.db);
  }

  async scan(options: SupersedeScanOptions): Promise<SupersedeScanSummary> {
    const summary: SupersedeScanSummary = {
      status: 'completed',
      pairsConsidered: 0,
      judged: 0,
      skippedDuplicate: 0,
      skippedDismissed: 0,
      skippedNoEmbedding: 0,
      failed: 0,
      rejudged: 0,
      priorityPairs: 0,
      priorityJudged: 0,
      priorityCapped: 0,
      skippedFailed: 0,
      skippedWithheld: 0,
      byVerdict: { confirmed: 0, partial: 0, pending: 0, compatible: 0 },
    };

    const { port, model } = this.deps;
    if (!port || !model) {
      summary.status = 'not_configured';
      await runWithLlmUsageLogicalContext('supersede_judge', options.runId, async () => {
        recordLlmUsageLogicalFinal({ finalPath: 'not_configured', finalReason: 'no_llm_client' });
      });
      return summary;
    }

    const lookbackDays = options.lookbackDays ?? SUPERSEDE_DEFAULT_LOOKBACK_DAYS;
    const maxPairs = options.maxPairs ?? SUPERSEDE_DEFAULT_MAX_PAIRS;
    const { pairs, withoutEmbedding } = await buildPairs(this.deps.db, lookbackDays);
    summary.skippedNoEmbedding = withoutEmbedding;
    summary.pairsConsidered = pairs.length;
    summary.priorityPairs = pairs.filter((pair) => pair.priority).length;

    let attempts = 0;
    let priorityAttempts = 0;
    // 상한이 홀수면 올림(상한 1이면 같은 대상 후보가 1). 같은 대상 후보는 한 번 판정하면 이력으로 빠져 계속 몫을 쥐지 않는다.
    const priorityBudget = Math.ceil(maxPairs / 2);
    let consecutiveFailures = 0;
    let breakerTripped = false;
    /** 되풀이 실패는 run 끝에 센다. 차단기가 걸리면 버린다. */
    const repeatFailures: JudgeFailureKey[] = [];
    const failureKey = (oldScoped: ScopedMemory, nextScoped: ScopedMemory): JudgeFailureKey => ({
      oldMemoryId: oldScoped.id,
      newMemoryId: nextScoped.id,
      inputHash: computeSupersedeInputHash({ promptVersion: SUPERSEDE_PROMPT_VERSION, provider: port.provider, model, old: oldScoped, next: nextScoped }),
    });
    const failedTooOften = (oldScoped: ScopedMemory, nextScoped: ScopedMemory): boolean =>
      this.repository.judgeFailureCount(failureKey(oldScoped, nextScoped)) >= JUDGE_FAILURE_SKIP_AFTER;
    /** 둘 다 보내도 될 때만 쌍을 준다. 한쪽이라도 첨부 글이면 판정하지 않는다 (#1937) */
    const sendablePair = (oldScoped: ScopedMemory, nextScoped: ScopedMemory): [Outbound<ScopedMemory>, Outbound<ScopedMemory>] | null => {
      const [sendableOld, sendableNext] = splitOutbound(this.deps.db, [oldScoped, nextScoped]).sendable;
      if (!sendableOld || !sendableNext) {
        summary.skippedWithheld += 1;
        return null;
      }
      return [sendableOld, sendableNext];
    };
    const judgeOne = (oldScoped: Outbound<ScopedMemory>, nextScoped: Outbound<ScopedMemory>, oldContentSha256: string, newContentSha256: string) =>
      runWithLlmUsageLogicalContext('supersede_judge', options.runId, async (): Promise<JudgeStep> => {
        const outcome = await judgeSupersedePair(port, model, oldScoped, nextScoped);
        const usage = { provider: port.provider, model };
        if (outcome.kind === 'judged') {
          const { judgment } = outcome;
          this.repository.insertCandidate({
            oldMemoryId: oldScoped.id,
            newMemoryId: nextScoped.id,
            ownerId: nextScoped.ownerId,
            projectId: nextScoped.projectId,
            privacyScope: nextScoped.privacyScope,
            memoryType: nextScoped.type,
            verdict: judgment.verdict,
            rationale: judgment.rationale,
            evidenceQuote: judgment.evidenceQuote,
            oldEvidenceQuote: judgment.oldEvidenceQuote,
            oldContentSha256,
            newContentSha256,
            provider: port.provider,
            model,
            promptVersion: SUPERSEDE_PROMPT_VERSION,
            inputHash: computeSupersedeInputHash({
              promptVersion: SUPERSEDE_PROMPT_VERSION,
              provider: port.provider,
              model,
              old: oldScoped,
              next: nextScoped,
            }),
            llmLogicalRequestId: getLlmUsageLogicalContext()?.logicalRequestId ?? null,
          });
          summary.judged += 1;
          summary.byVerdict[judgment.verdict] += 1;
          recordLlmUsageLogicalFinal({ finalPath: 'llm', ...usage });
          return 'judged';
        }
        if (outcome.kind === 'rate_limited') {
          recordLlmUsageLogicalFinal({ finalPath: 'deferred', finalReason: 'rate_limited', ...usage });
          return 'rate_limited';
        }
        recordLlmUsageLogicalFinal({ finalPath: 'failed', finalReason: outcome.reason, ...usage });
        summary.failed += 1;
        if (outcome.reason !== 'parse_failed') {
          return 'failed';
        }
        // 응답을 못 읽은 쌍은 남겨 두고, 같은 입력이 다시 못 읽히면 낱개 실패로 본다. 제공자 실패(llm_failed)는 장애일 수 있어 남기지 않는다 (#1939)
        const key = failureKey(oldScoped, nextScoped);
        if (this.repository.judgeFailureCount(key) === 0) {
          this.repository.recordJudgeFailure(key, outcome.reason);
          return 'failed';
        }
        repeatFailures.push(key);
        return 'pair_failed';
      });
    /** 이력 때문에 판정하지 않는 쌍이면 요약 칸 이름. */
    const historySkip = (
      oldScoped: ScopedMemory,
      nextScoped: ScopedMemory,
      oldContentSha256: string,
      newContentSha256: string,
    ): 'skippedDismissed' | 'skippedDuplicate' | 'skippedFailed' | null => {
      if (this.repository.hasDismissedPair(oldScoped.id, nextScoped.id, oldContentSha256, newContentSha256)) {
        return 'skippedDismissed';
      }
      // #1840: 본문이 같은 쌍은 제공자나 프롬프트가 바뀌어도 다시 판정하지 않는다. 검토 목록이 쌍을 묶지 않는다.
      if (
        this.repository.hasJudgedPair({
          oldMemoryId: oldScoped.id,
          newMemoryId: nextScoped.id,
          oldContentSha256,
          newContentSha256,
          ownerId: nextScoped.ownerId,
          projectId: nextScoped.projectId,
          privacyScope: nextScoped.privacyScope,
          memoryType: nextScoped.type,
        })
      ) {
        return 'skippedDuplicate';
      }
      return failedTooOften(oldScoped, nextScoped) ? 'skippedFailed' : null;
    };
    /** false 면 이 run 을 멈춘다. */
    const record = (step: JudgeStep): boolean => {
      if (step === 'failed') {
        consecutiveFailures += 1;
      } else if (step !== 'pair_failed') {
        consecutiveFailures = 0;
      }
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        breakerTripped = true;
      }
      if (step === 'rate_limited' || breakerTripped) {
        summary.status = 'deferred';
        return false;
      }
      return true;
    };

    // #1943, #1982: 옛 판정기의 확정을 남은 예산 안에서 고친 판정기로 다시 판정한다. 본문이 바뀐 쌍은 위의 새 판정이 맡는다.
    const rejudgeRequested = async (): Promise<void> => {
      for (const row of listSupersedeRejudgeRequested(this.deps.db, SUPERSEDE_PROMPT_VERSION, options.autoApply)) {
        if (attempts >= maxPairs) {
          break;
        }
        const old = findSupersedeApplyMemory(this.deps.db, row.oldMemoryId);
        const next = findSupersedeApplyMemory(this.deps.db, row.newMemoryId);
        if (
          !old || !next || old.isDeleted || next.isDeleted ||
          sha256Hex(old.content) !== row.oldContentSha256 || sha256Hex(next.content) !== row.newContentSha256
        ) {
          this.repository.clearRejudgeRequest(row.id);
          continue;
        }
        if (failedTooOften(old, next)) {
          summary.skippedFailed += 1;
          continue;
        }
        const sendable = sendablePair(old, next);
        if (!sendable) {
          continue;
        }
        attempts += 1;
        summary.rejudged += 1;
        if (!record(await judgeOne(...sendable, row.oldContentSha256, row.newContentSha256))) {
          break;
        }
      }
    };

    let nextId: string | null = null;
    let nextText: string | undefined;
    for (const { old, next, priority } of pairs) {
      if (nextId !== next.id) {
        nextId = next.id;
        nextText = getMemoryContentById(this.deps.db, next.id);
      }
      const oldText = getMemoryContentById(this.deps.db, old.id);
      if (oldText === undefined || nextText === undefined) {
        continue;
      }
      const oldContentSha256 = sha256Hex(oldText);
      const newContentSha256 = sha256Hex(nextText);
      const skip = historySkip(toScoped(old, oldText), toScoped(next, nextText), oldContentSha256, newContentSha256);
      if (skip) {
        summary[skip] += 1;
        continue;
      }
      const sendable = sendablePair(toScoped(old, oldText), toScoped(next, nextText));
      if (!sendable) {
        continue;
      }
      // 우선 쌍은 한 번 실행 상한의 절반까지만. 옛 판정 기록에서 우선 쌍의 확정 비율(3/27)이 나머지(92/895)와 비슷해 나머지 몫을 남긴다 (#1939)
      if (priority && priorityAttempts >= priorityBudget) {
        summary.priorityCapped += 1;
        continue;
      }
      if (attempts >= maxPairs) {
        break;
      }
      attempts += 1;
      if (priority) {
        priorityAttempts += 1;
      }
      const step = await judgeOne(...sendable, oldContentSha256, newContentSha256);
      if (priority && step === 'judged') {
        summary.priorityJudged += 1;
      }
      if (!record(step)) {
        break;
      }
    }

    if (summary.status === 'completed') {
      await rejudgeRequested();
    }
    if (!breakerTripped) {
      for (const key of repeatFailures) {
        this.repository.recordJudgeFailure(key, 'parse_failed');
      }
    }
    return summary;
  }
}
