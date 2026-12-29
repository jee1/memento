import { redactTogether } from '@memento/agent-integration';
import { LIMITS } from '../../../shared/constants/relation-constants.js';
import type { MemoryItem } from '../../../shared/types/memory.types.js';
import type { UnifiedEmbeddingService } from '../../embedding/index.js';
import { filterRelationCandidatesByEmbedding } from './llm-relation-extractor/embedding-candidate-filter.js';

/** Chat prompts already append '...' past this length. Jev state uses the same clip. */
export const RELATION_TEXT_CHARS = 200;

const AVG_TOKENS_PER_MEMORY = 50;

/** 밖의 판정기로 보내는 새 기억의 글과 후보. 둘 다 가린 글이다. */
export interface RelationTextsToSend {
  /** 새 기억의 글. 자르지 않았다 */
  sourceText: string;
  pool: MemoryItem[];
}

export function clipRelationText(text: string, chars: number): string {
  if (text.length <= chars) {
    return text;
  }
  // A cut inside a surrogate pair leaves a lone surrogate, which System One rejects as invalid Unicode.
  const end = /[\uD800-\uDBFF]/.test(text.charAt(chars - 1)) ? chars - 1 : chars;
  return `${text.substring(0, end)}...`;
}

/** 새 기억과 후보를 함께 가린다. 자르면 값의 앞부분만 남아 규칙에 안 걸리기도 하므로 가린 뒤에 자른다. */
export function compressRelationMemories(
  source: MemoryItem,
  memories: readonly MemoryItem[],
  maxTokens: number = LIMITS.MAX_PROMPT_TOKENS,
): RelationTextsToSend {
  const kept = memories.slice(0, Math.floor(maxTokens / AVG_TOKENS_PER_MEMORY));
  const [sourceText = '', ...texts] = redactTogether([source.content, ...kept.map((memory) => memory.content)]).texts;
  return {
    sourceText,
    pool: kept.map((memory, i) => ({ ...memory, content: clipRelationText(texts[i]!, RELATION_TEXT_CHARS) })),
  };
}

/** Same shrink the chat extractor uses: embedding top-N, then ~10 items × 200 chars. */
export async function prepareRelationCandidatePool(
  embedding: UnifiedEmbeddingService,
  source: MemoryItem,
  existing: readonly MemoryItem[],
  candidateLimit: number,
): Promise<RelationTextsToSend> {
  const filtered = await filterRelationCandidatesByEmbedding(
    embedding,
    source,
    [...existing],
    candidateLimit,
  );
  return compressRelationMemories(source, filtered);
}
