/**
 * #1940: 확정(confirmed) 판정에 근거 인용이 있는 대체 후보를 사람 검토 없이 적용한다.
 *
 * 적용은 사람이 누르는 경로와 같은 트랜잭션(applySupersedeCandidate)을 `auto: true` 로 부른다.
 * 지우지 않는다. 옛 기억에 superseded_by 포인터만 걸고 사건에 actor `auto:supersede-judge` 로 남으므로
 * 복원 경로와 `include_superseded` 조회가 그대로 동작한다. LLM 을 부르지 않는다.
 */
import type Database from 'better-sqlite3';
import { logger } from '../../../shared/utils/logger.js';
import { listAutoApplySupersedeCandidateIds } from '../repositories/memory-item-repository.js';
import { applySupersedeCandidate, AUTO_APPLY_MIN_QUOTE_CHARS } from './supersede-apply-service.js';
import { SUPERSEDE_PROMPT_VERSION } from './supersede-judge.js';

/** 켜자마자 쌓인 후보가 한꺼번에 포인터를 받지 않게 한 번에 적용하는 수를 제한한다. 남은 후보는 다음 스캔이 맡는다. */
const AUTO_APPLY_MAX_PER_RUN = 50;

export interface SupersedeAutoApplySummary {
  considered: number;
  applied: number;
  /** 거절 사유별 건수. 대기열에 그대로 남는다. */
  rejected: Record<string, number>;
}

/**
 * episodic 은 기본으로 뺀다. 사본 표본에서 episodic 확정 후보는 같은 일의 진행 기록이나 서로 다른 일이 많아
 * 옛 기록이 틀린 것이 아니었다(semantic 은 대체가 맞았다). 사람이 켜면 episodic 도 적용한다.
 */
export function autoApplyConfirmedCandidates(
  db: Database.Database,
  options: { includeEpisodic?: boolean } = {},
): SupersedeAutoApplySummary {
  const ids = listAutoApplySupersedeCandidateIds(db, {
    includeEpisodic: options.includeEpisodic ?? false,
    minQuoteChars: AUTO_APPLY_MIN_QUOTE_CHARS,
    promptVersion: SUPERSEDE_PROMPT_VERSION,
  }).slice(0, AUTO_APPLY_MAX_PER_RUN);
  const summary: SupersedeAutoApplySummary = { considered: ids.length, applied: 0, rejected: {} };
  const reject = (reason: string) => {
    summary.rejected[reason] = (summary.rejected[reason] ?? 0) + 1;
  };
  for (const candidateId of ids) {
    try {
      const outcome = applySupersedeCandidate(db, { candidateId, auto: true });
      if (outcome.kind === 'applied') {
        summary.applied += 1;
      } else {
        reject(outcome.kind === 'rejected' ? outcome.reason : outcome.kind);
      }
    } catch (error) {
      reject('error');
      logger.warn('supersede 자동 적용 실패', { candidateId, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return summary;
}
