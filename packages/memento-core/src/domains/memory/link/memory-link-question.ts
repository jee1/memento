/**
 * remember 응답에 붙일 「앞 기록에 이을지」 물음을 만든다 (MEMENTO_MEMORY_LINK=record).
 */

import { randomBytes } from 'node:crypto';
import { LOCAL_EMBEDDING_MODEL } from '../../../shared/config/embedding-models.js';
import { callerMemoryScope } from '../../../tools/caller-scope.js';
import type { ToolContext } from '../../../tools/types.js';
import type { RememberToolHost } from '../remember/remember-tool-host.js';
import { findLinkCandidates } from './memory-link-candidates.js';
import {
  LINK_EARLIER_LABEL,
  LINK_NEWER_LABEL,
  LINK_QUESTION_CLOSING,
  LINK_QUESTION_INTRO,
  LINK_QUESTION_RULES,
} from './memory-link-text.js';

export interface LinkQuestion {
  memory_id: string;
  earlier_id: string;
  question: string;
}

interface LinkMemory {
  id: string;
  content: string;
  created_at: string;
}

/** 본문은 저장된 자료라 경계 표시를 흉내 낼 수 있다 */
function renderRecord(label: string, memory: LinkMemory, marker: string): string {
  const content = memory.content.replaceAll('<<<', '‹‹‹').replaceAll('>>>', '›››');
  return [`[${label}] 저장 ${memory.created_at}`, `<<<${label} ${marker}`, content, `${label} ${marker}>>>`].join('\n');
}

export function renderLinkQuestion(newer: LinkMemory, earlier: LinkMemory): LinkQuestion {
  const marker = randomBytes(4).toString('hex');
  const question = [
    LINK_QUESTION_INTRO,
    renderRecord(LINK_EARLIER_LABEL, earlier, marker),
    renderRecord(LINK_NEWER_LABEL, newer, marker),
    LINK_QUESTION_RULES.join('\n'),
    LINK_QUESTION_CLOSING,
  ].join('\n\n');
  return { memory_id: newer.id, earlier_id: earlier.id, question };
}

/** 저장을 확정한 뒤에 부른다. 무엇이 실패해도 던지지 않고 undefined 를 돌려준다 */
export function askMemoryLink(
  context: ToolContext,
  input: { memoryId: string; ownerId: string | null; queryVector: { embedding: number[]; provider: string } | undefined },
  host: Pick<RememberToolHost, 'logWarning'>,
): LinkQuestion | undefined {
  try {
    const { memoryId, ownerId, queryVector } = input;
    if (context.canReadMemories === false || !queryVector || queryVector.provider !== 'minilm') return undefined;

    const candidates = findLinkCandidates(
      context.db,
      memoryId,
      queryVector.embedding,
      callerMemoryScope(context),
      LOCAL_EMBEDDING_MODEL.memorySimilarity.memoryLink,
    );
    const best = candidates[0];
    if (!best) return undefined;

    const rows = context.db
      .prepare('SELECT id, content, created_at FROM memory_item WHERE id IN (?, ?)')
      .all(memoryId, best.id) as LinkMemory[];
    const newer = rows.find((row) => row.id === memoryId);
    const earlier = rows.find((row) => row.id === best.id);
    if (!newer || !earlier) return undefined;

    context.services.telemetryService?.record({
      eventType: 'memory.link.asked',
      outcome: 'success',
      ownerId,
      extraData: {
        memory_id: memoryId,
        earlier_id: best.id,
        similarity: Math.round(best.similarity * 10000) / 10000,
        candidates: candidates.length,
      },
    });
    return renderLinkQuestion(newer, earlier);
  } catch (error) {
    host.logWarning('memory link question skipped', {
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}
