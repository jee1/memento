/**
 * 새 기억을 이을지 물을 앞 기록을 찾는다 (MEMENTO_MEMORY_LINK).
 * 저장 응답의 물음과 link_memory 의 확인이 같은 함수를 쓴다. 그래야 물은 짝만 답으로 받는다.
 */

import type Database from 'better-sqlite3';
import type { CallerMemoryScope } from '../../../shared/utils/owned-ids.js';
import { attachmentMemoriesAmong } from '../../../shared/utils/attachment-egress.js';
import { loadCurrentNativeVectors } from '../../../shared/utils/current-native-embedding.js';
import { cosineSimilarity } from '../../../shared/utils/vector-math.js';
import { issueNumbers } from '../related/related-memories.js';
import {
  findCurrentLinkRow,
  findEarlierLinkRowsMentioningIssue,
  type LinkRow,
} from '../repositories/memory-item-repository.js';

/** 본문에서 번호를 찾는 앞 글자 수. 뒤쪽의 번호는 지나가며 언급한 다른 일일 때가 많다 */
const HEAD_CHARS = 200;
/** 한 번호에 이 수를 넘는 앞 기록이 확인되면 흔한 번호라 그 번호를 통째로 버린다 */
const ISSUE_GROUP_MAX = 15;
/** 한 번호로 FTS 를 부를 때 읽는 행 수 상한 */
const ISSUE_SCAN_LIMIT = 300;
/** 기억 하나에서 번호로 볼 최대 개수 */
const ISSUES_PER_MEMORY_MAX = 8;

export interface LinkCandidate {
  id: string;
  similarity: number;
}

function parseTags(tagsJson: string | null): string[] {
  try {
    const tags: unknown = JSON.parse(tagsJson ?? '[]');
    return Array.isArray(tags) ? tags.filter((tag) => typeof tag === 'string') : [];
  } catch {
    return [];
  }
}

/** 표기(`#`, 이슈, issue, PR)가 붙은 번호만 센다. 맨 숫자 태그 `1234` 는 날짜나 다른 수이기도 해서 번호로 보지 않는다 */
function linkIssueNumbers(headAndNext: string, tagsJson: string | null): string[] {
  // 앞 글자 수를 넘으면 한 글자를 더 읽은 것이다. 경계에 걸친 #2175 를 217 로 읽지 않게 걸친 낱말을 버린다
  const head = [...headAndNext].length > HEAD_CHARS ? headAndNext.replace(/[\dA-Za-z]+$/, '') : headAndNext;
  const numbers = new Set([head, ...parseTags(tagsJson)].flatMap(issueNumbers));
  return [...numbers].slice(0, ISSUES_PER_MEMORY_MAX);
}

/** 유사도를 뺀 나머지 규칙(번호, 범위, 순서, 첨부)에 맞는 앞 기록 */
export function findSameIssueEarlier(
  db: Database.Database,
  memoryId: string,
  scope: CallerMemoryScope,
): Map<string, LinkRow> {
  const none = new Map<string, LinkRow>();
  const newer = findCurrentLinkRow(db, memoryId, scope, HEAD_CHARS + 1);
  if (!newer || newer.type !== 'episodic') return none;

  const collected = new Map<string, LinkRow>();
  for (const issue of linkIssueNumbers(newer.head, newer.tags)) {
    const rows = findEarlierLinkRowsMentioningIssue(db, issue, newer, HEAD_CHARS + 1, ISSUE_SCAN_LIMIT);
    const same = rows.filter((row) => linkIssueNumbers(row.head, row.tags).includes(issue));
    if (rows.length >= ISSUE_SCAN_LIMIT || same.length > ISSUE_GROUP_MAX) continue;
    for (const row of same) collected.set(row.id, row);
  }
  if (collected.size === 0) return none;

  // 첨부 글(사진 설명, 받아쓰기)은 recall 로 직접 찾을 때만 보여 준다
  const attachmentIds = attachmentMemoriesAmong(db, [memoryId, ...collected.keys()]);
  if (attachmentIds.has(memoryId)) return none;
  for (const id of attachmentIds) collected.delete(id);
  return collected;
}

/** 유사도 큰 순, 같으면 늦게 저장한 순 */
export function findLinkCandidates(
  db: Database.Database,
  memoryId: string,
  vector: number[],
  scope: CallerMemoryScope,
  minSimilarity: number,
): LinkCandidate[] {
  const earlier = findSameIssueEarlier(db, memoryId, scope);
  if (earlier.size === 0) return [];

  const vectors = loadCurrentNativeVectors(db, [...earlier.keys()], 'minilm');
  const scored: LinkCandidate[] = [];
  for (const id of earlier.keys()) {
    const stored = vectors.get(id)?.embedding;
    if (!stored) continue;
    const similarity = cosineSimilarity(vector, stored);
    if (similarity >= minSimilarity) scored.push({ id, similarity });
  }
  scored.sort((a, b) => {
    if (b.similarity !== a.similarity) return b.similarity - a.similarity;
    const rowA = earlier.get(a.id)!;
    const rowB = earlier.get(b.id)!;
    if (rowA.created_at !== rowB.created_at) return rowB.created_at.localeCompare(rowA.created_at);
    return rowB.row_no - rowA.row_no;
  });
  return scored;
}
