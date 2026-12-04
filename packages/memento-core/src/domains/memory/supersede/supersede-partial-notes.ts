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
 * 번들과 같은 셈(4글자 1토큰)으로 tokensLeft 안에 드는 줄만 싣는다. 단 첫 줄은 남은 몫이 없어도 넣는다.
 * 주입 본문이 예산을 다 쓴 때가 옛 값이 그대로 쓰이기 가장 쉬운 때라서다.
 */
export function formatPartialSupersedeSection(
  memoryIds: readonly string[],
  notes: ReadonlyMap<string, PartialSupersedeNote[]>,
  tokensLeft: number,
): { text: string; count: number } {
  const lines = memoryIds.flatMap((id, index) =>
    (notes.get(id) ?? []).map((note) => `- ${index + 1}번 기억은 일부 값이 바뀜: ${note.memory_id}`),
  );
  const render = () => ['## 일부 값이 바뀐 기억', ...lines].join('\n');
  while (lines.length > 1 && Math.ceil(render().length / 4) > tokensLeft) {
    lines.pop();
  }
  return lines.length > 0 ? { text: render(), count: lines.length } : { text: '', count: 0 };
}
