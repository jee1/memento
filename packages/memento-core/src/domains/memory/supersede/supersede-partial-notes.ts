/**
 * #1943: 부분 대체 판정을 recall 결과에 표시한다.
 *
 * 부분 대체는 옛 기억에 아직 참인 사실이 남는 판정이라 옛 기억을 숨기지 않는다. 대신 옛 항목에
 * 어느 새 기억이 일부 값을 바꿨는지 붙인다. 근원은 대체 후보 행이고 새 관계 종류를 만들지 않는다
 * (관계 종류 목록은 LLM 관계 추출이 받는 값이기도 하다). 표시를 없애려면 그 후보를 기각한다.
 */
import type Database from 'better-sqlite3';
import { findSupersedeApplyMemory } from '../repositories/memory-item-repository.js';
import { SupersedeCandidateRepository } from './supersede-candidate-repository.js';

export interface PartialSupersedeNote {
  memory_id: string;
  note: string;
}

/** 옛 기억 id 별 표시. 두 인용이 지금 본문에 있고, 두 기억이 지워지지 않았고, 범위가 같은 판정만 쓴다. */
export function findPartialSupersedeNotes(
  db: Database.Database,
  oldMemoryIds: readonly string[],
): Map<string, PartialSupersedeNote[]> {
  const notes = new Map<string, PartialSupersedeNote[]>();
  for (const row of new SupersedeCandidateRepository(db).listPartialForOldMemories([...new Set(oldMemoryIds)])) {
    const old = findSupersedeApplyMemory(db, row.oldMemoryId);
    const next = findSupersedeApplyMemory(db, row.newMemoryId);
    if (
      !old || !next || old.isDeleted || next.isDeleted ||
      old.ownerId !== next.ownerId || old.projectId !== next.projectId || old.privacyScope !== next.privacyScope ||
      !old.content.includes(row.oldEvidenceQuote) || !next.content.includes(row.evidenceQuote)
    ) {
      continue;
    }
    const list = notes.get(old.id) ?? [];
    if (!list.some((note) => note.memory_id === next.id)) {
      list.push({ memory_id: next.id, note: `일부 값이 ${next.id} 로 바뀜` });
    }
    notes.set(old.id, list);
  }
  return notes;
}
