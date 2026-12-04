/**
 * #1943: 부분 대체 판정을 recall 결과에 표시한다.
 *
 * 부분 대체는 옛 기억에 아직 참인 사실이 남는 판정이라 옛 기억을 숨기지 않는다. 대신 옛 항목에
 * 어느 새 기억이 일부 값을 바꿨는지 붙인다. 근원은 대체 후보 행이고 새 관계 종류를 만들지 않는다
 * (관계 종류 목록은 LLM 관계 추출이 받는 값이기도 하다). 표시를 없애려면 그 후보를 기각한다.
 */
import type Database from 'better-sqlite3';
import { findPartialSupersedeRows } from '../repositories/memory-item-repository.js';
import { quoteInContent } from './supersede-apply-service.js';
import { SERVER_LINE_HEADS } from '../../../shared/utils/server-line-heads.js';

export interface PartialSupersedeNote {
  memory_id: string;
  note: string;
}

/** 옛 기억 id 별 표시. 두 인용(8자 이상)이 지금 두 본문에 있는 판정만 쓴다. 한 번의 조회로 읽는다. */
export function findPartialSupersedeNotes(
  db: Database.Database,
  oldMemoryIds: readonly string[],
): Map<string, PartialSupersedeNote[]> {
  const notes = new Map<string, PartialSupersedeNote[]>();
  for (const row of findPartialSupersedeRows(db, [...new Set(oldMemoryIds)])) {
    if (!quoteInContent(row.oldEvidenceQuote, row.oldContent) || !quoteInContent(row.evidenceQuote, row.newContent)) {
      continue;
    }
    const list = notes.get(row.oldMemoryId) ?? [];
    if (!list.some((note) => note.memory_id === row.newMemoryId)) {
      list.push({ memory_id: row.newMemoryId, note: `일부 값이 ${row.newMemoryId} 로 바뀜` });
    }
    notes.set(row.oldMemoryId, list);
  }
  return notes;
}

/**
 * memory_injection 끝에 붙일 절(#1943). 주입 본문은 기억을 번호로만 보여 주니 그 번호로 가리킨다.
 * 예산은 주입 번들이 이 절까지 합쳐 맞춘다(appendixTokens). 표시가 가리키는 항목이 빠지면 그 줄도 없다.
 */
export function formatPartialSupersedeSection(
  memoryIds: readonly string[],
  notes: ReadonlyMap<string, PartialSupersedeNote[]>,
): { text: string; count: number } {
  const lines = memoryIds.flatMap((id, index) =>
    (notes.get(id) ?? []).map((note) => SERVER_LINE_HEADS.partialSupersedeItem.render(index + 1, note.memory_id)),
  );
  return lines.length > 0 ? { text: [SERVER_LINE_HEADS.partialSupersedeHeading.render(), ...lines].join('\n'), count: lines.length } : { text: '', count: 0 };
}

/**
 * 기억 id 별로 부분 대체 표시를 한 번씩만 읽어 두는 조회기(#1943). 아직 읽지 않은 id 만 더 읽는다.
 * 표시는 덤이라 조회가 실패하면 onError 를 부르고 그 id 들은 표시 없이 간다.
 */
export function createPartialNotesProvider(
  db: Database.Database | null | undefined,
  onError: (error: unknown) => void,
): (memoryIds: readonly string[]) => ReadonlyMap<string, PartialSupersedeNote[]> {
  const cache = new Map<string, PartialSupersedeNote[]>();
  const looked = new Set<string>();
  return (memoryIds) => {
    const missing = [...new Set(memoryIds)].filter((id) => !looked.has(id));
    if (db && missing.length > 0) {
      try {
        for (const [id, notes] of findPartialSupersedeNotes(db, missing)) {
          cache.set(id, notes);
        }
      } catch (error) {
        onError(error);
      }
    }
    missing.forEach((id) => looked.add(id));
    return cache;
  };
}
