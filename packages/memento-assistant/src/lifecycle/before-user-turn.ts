// packages/memento-assistant/src/lifecycle/before-user-turn.ts
import { attachmentNoteLines, fenceServerNotes, fenceStoredMaterial } from '@jee1/memento-client';
import type { BeforeUserTurnInput, BeforeUserTurnResult, Policy } from '../types.js';
import type { Transport } from '../transport/transport.js';
import { shouldAutoRecall } from '../policy/auto-recall-policy.js';
import { scopeRecallFilters } from '../scoping/channel-scope.js';
import type { AssistantLogger } from '../fallback/logger.js';

interface Deps {
  transport: Transport;
  policy: Required<Policy>;
  ownerId?: string;
  channel?: string;
  logger: AssistantLogger;
  breaker: { canPass(): boolean; recordSuccess(): void; recordFailure(): void };
}

export async function beforeUserTurn(deps: Deps, input: BeforeUserTurnInput): Promise<BeforeUserTurnResult> {
  const empty: BeforeUserTurnResult = { systemContext: '', references: [], degraded: false };
  const degraded: BeforeUserTurnResult = { systemContext: '', references: [], degraded: true };

  if (!shouldAutoRecall(deps.policy.autoRecall, input.userMessage)) return empty;
  if (!deps.breaker.canPass()) {
    deps.logger.warn('memento circuit open — skipping recall');
    return degraded;
  }

  try {
    const filters = scopeRecallFilters(
      { ownerId: deps.ownerId, channel: deps.channel, crossChannelRecall: deps.policy.crossChannelRecall },
      {},
      deps.logger,
    );
    const result = await withTimeout(
      deps.transport.recall(input.userMessage, filters, deps.policy.recallLimit, true),
      deps.policy.recallTimeoutMs,
    );
    deps.breaker.recordSuccess();
    // 첨부 위치(#1937)는 기억을 번호로 가리켜, 위치가 있을 때만 항목에 번호를 붙인다.
    const notes = fenceServerNotes(result.items.flatMap((i, index) => attachmentNoteLines(index + 1, i.attachments)));
    // 본문 안 줄바꿈을 들여 써서 다음 줄이 새 항목처럼 보이지 않게 한다.
    const body = result.items
      .map((i, index) => `- ${notes ? `${index + 1}번 기억: ` : ''}${i.content.replace(/\r\n?|[\n\u2028\u2029\u0085]/g, '\n  ')}`)
      .join('\n');
    const systemContext = result.items.length === 0 ? '' : [fenceStoredMaterial(body), notes].filter(Boolean).join('\n\n');
    return {
      systemContext,
      references: result.items.map(i => ({ id: i.id, type: i.type, importance: i.importance })),
      degraded: false,
    };
  } catch (err) {
    deps.breaker.recordFailure();
    deps.logger.warn(`memento recall failed: ${err instanceof Error ? err.message : String(err)}`);
    return degraded;
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const id = setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms);
    p.then(v => { clearTimeout(id); resolve(v); }, e => { clearTimeout(id); reject(e); });
  });
}
