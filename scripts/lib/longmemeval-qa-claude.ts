/**
 * LongMemEval-S 정답률 측정(#1857)의 Claude 호출과 이어 돌리기 작업 큐.
 * 실패 로그에는 문항 id 와 HTTP status 만 남기고 문항, 답 원문은 남기지 않는다.
 */
import Anthropic from '@anthropic-ai/sdk';
import type { CallUsage } from './longmemeval-qa-protocol.js';

const REQUEST_TIMEOUT_MS = 180_000;
const MAX_ATTEMPTS = 6;

function log(message: string): void {
  process.stderr.write(`[longmemeval-qa] ${message}\n`);
}

export async function callClaude(
  client: Anthropic,
  model: string,
  prompt: string,
  maxTokens: number,
): Promise<{ text: string; stop_reason: string | null; usage: CallUsage }> {
  for (let attempt = 1; ; attempt++) {
    try {
      // 운영 어댑터(AnthropicChatLlm)와 같은 설정: temperature 없음, thinking adaptive, effort medium.
      const response = await client.messages.create(
        {
          model,
          max_tokens: maxTokens,
          messages: [{ role: 'user', content: prompt }],
          thinking: { type: 'adaptive' },
          output_config: { effort: 'medium' },
        },
        { timeout: REQUEST_TIMEOUT_MS },
      );
      return {
        text: response.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join(''),
        stop_reason: response.stop_reason,
        usage: { input_tokens: response.usage.input_tokens, output_tokens: response.usage.output_tokens },
      };
    } catch (error) {
      const retryable =
        error instanceof Anthropic.RateLimitError ||
        error instanceof Anthropic.APIConnectionError ||
        (error instanceof Anthropic.APIError && typeof error.status === 'number' && error.status >= 500);
      if (!retryable || attempt >= MAX_ATTEMPTS) {
        throw error;
      }
      await new Promise((done) => setTimeout(done, Math.min(60_000, 2_000 * 2 ** attempt)));
    }
  }
}

export async function forEachPending<T extends { id: string }>(
  items: T[],
  doneIds: Set<string>,
  concurrency: number,
  work: (item: T) => Promise<void>,
): Promise<number> {
  const pending = items.filter((item) => !doneIds.has(item.id));
  let next = 0;
  let failures = 0;
  const worker = async (): Promise<void> => {
    while (next < pending.length) {
      const item = pending[next++]!;
      try {
        await work(item);
      } catch (error) {
        failures++;
        const reason = error instanceof Anthropic.APIError ? `status ${error.status}` : (error as Error).name;
        log(`failed ${item.id}: ${reason}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  return failures;
}
