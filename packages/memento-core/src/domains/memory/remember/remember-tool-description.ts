/**
 * remember 의 그림 설명 작업 넣기와 같은 요청 찾기 (#1937 단계 9, spec 21.2, 21.3).
 * fs 와 자식 프로세스를 쓰지 않아 정적으로 불러도 된다(사본 만들기는 remember-tool-attachments 가 첨부 호출에서만 불러온다).
 */
import type Database from 'better-sqlite3';
import { mergeOriginAttachments, type OriginAttachment, pendingDescriptionForm } from '../attachment/attachment-body.js';
import { describingMemoryIds } from '../attachment/attachment-transcription-scope.js';
import { insertDescriptionJob } from '../attachment/attachment-description-job.js';
import {
  findMemoriesWithToken,
  reconfirmMemoryRow,
  type MemoryReconfirmIncoming,
  type MemoryReconfirmResult,
  type MemoryReconfirmScope,
  writeOriginSource,
} from '../repositories/memory-item-repository.js';

/** 기억 행과 같은 트랜잭션에서 넣을 그림 설명 작업들 */
export interface DescriptionJobPlan {
  /** 작업 id(사본 이름). 첨부 차례 */
  jobIds: readonly string[];
  /** 그 그림들의 원본 sha256. 같은 요청의 후보를 고르는 데 쓴다 */
  sha256s: readonly string[];
}

/** 기억 행을 쓴 트랜잭션 안에서 부른다. 대기열이 차면 던져 기억 행도 되돌린다 */
export function enqueueDescriptionJobs(db: Database.Database, memoryId: string, plan: DescriptionJobPlan, createdAt: string): void {
  for (const id of plan.jobIds) insertDescriptionJob(db, { id, memoryId, createdAt });
}

function attachmentsOf(originSource: string | null): Array<Partial<OriginAttachment>> {
  try {
    const list = (JSON.parse(originSource ?? '{}') as { attachments?: unknown } | null)?.attachments;
    return Array.isArray(list) ? list.filter((a): a is Partial<OriginAttachment> => typeof a === 'object' && a !== null) : [];
  } catch {
    return [];
  }
}

/** 새 작업을 만들지 않은 요청의 첨부 항목에서 작업 칸을 뺀다. 없는 작업을 가리키면 조회가 cancelled 로 읽는다 */
function withoutJobs(originSource: string): string {
  const origin = JSON.parse(originSource) as { attachments?: OriginAttachment[] };
  const attachments = (origin.attachments ?? []).map(({ described: _d, describer: _r, describe_error: _e, describe_job: _j, ...rest }) => rest);
  return JSON.stringify({ ...origin, attachments });
}

/**
 * 같은 요청을 다시 받았는지 본다(21.2). 쓰기 트랜잭션 안에서, 기억 행을 넣기 전에 부른다.
 * 본문이 뒤에 바뀌므로 두 본문의 설명 부분을 「쓰는 중」 으로 되돌려 견준다. 설명이 실패했거나, 대기인데 작업 행이 없는 기억은
 * 그대로 돌려주면 설명이 채워지지 않아 후보에서 뺀다. 찾으면 그 기억을 다시 확인됨으로 바꾸고 새 경로를 옛 기록에 더한다
 */
export function reconfirmSameRequest(
  db: Database.Database,
  scope: MemoryReconfirmScope,
  content: string,
  originSource: string,
  plan: DescriptionJobPlan,
  incoming: MemoryReconfirmIncoming,
): MemoryReconfirmResult | null {
  const pending = pendingDescriptionForm(content);
  for (const row of findMemoriesWithToken(db, scope, plan.sha256s[0]!)) {
    if (pendingDescriptionForm(row.content) !== pending) continue;
    const states = attachmentsOf(row.origin_source).flatMap((a) => (a.described ? [a.described] : []));
    if (states.includes('failed')) continue;
    // 작업마다 행이 하나다. 대기 항목 수만큼 살아 있어야 모든 설명이 채워진다
    const waiting = states.filter((s) => s === 'queued').length;
    if (waiting > 0 && (describingMemoryIds(db, [row.id]).get(row.id) ?? 0) < waiting) continue;
    const reconfirmed = reconfirmMemoryRow(db, row, incoming);
    if (!reconfirmed) continue;
    writeOriginSource(db, row.id, mergeOriginAttachments(withoutJobs(originSource), row.origin_source ?? originSource));
    return reconfirmed;
  }
  return null;
}
