import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it, vi } from 'vitest';
import type { IRetryManager } from '../../interfaces/retry-manager.interface.js';
import { mementoConfig } from '../../config/index.js';
import { AnthropicChatLlm, createAnthropicChatLlm, isRetryableAnthropicError } from './anthropic-chat-llm.js';
import { classifyLlmAttemptOutcome } from '../llm-usage/llm-usage-classify.js';
import { judgeSupersedePair } from '../../../domains/memory/supersede/supersede-judge.js';

const record = vi.hoisted(() => vi.fn());
vi.mock('../llm-usage/llm-usage-recorder.js', () => ({ recordLlmUsageAttempt: record }));

const retryManager: IRetryManager = { retry: (fn) => fn() };

const request = {
  model: 'claude-haiku-5-5',
  messages: [
    { role: 'system' as const, content: 'system rule' },
    { role: 'user' as const, content: 'user prompt' },
  ],
  temperature: 0,
  maxOutputTokens: 400,
  json: true,
};
const reply = (overrides: Record<string, unknown> = {}) => ({
  content: [{ type: 'text', text: '{"verdict":"pending"}' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 120, output_tokens: 30 },
  ...overrides,
});

function clientWith(create: ReturnType<typeof vi.fn>): Anthropic {
  return { messages: { create } } as unknown as Anthropic;
}

describe('AnthropicChatLlm (#1840)', () => {
  it('보내는 요청: system 분리, temperature 없음, thinking adaptive, effort medium, schema 가 있을 때만 format', async () => {
    const create = vi.fn().mockResolvedValue(reply());
    const llm = new AnthropicChatLlm(clientWith(create), retryManager);
    const schema = { type: 'object', properties: {}, required: [], additionalProperties: false };

    await llm.complete({ ...request, jsonSchema: schema });
    await llm.complete(request);

    const [withSchema, withoutSchema] = create.mock.calls.map((call) => call[0]);
    expect(withSchema).toEqual({
      model: 'claude-haiku-5-5',
      max_tokens: 400,
      system: 'system rule',
      messages: [{ role: 'user', content: 'user prompt' }],
      thinking: { type: 'adaptive' },
      output_config: { effort: 'medium', format: { type: 'json_schema', schema } },
    });
    expect(withSchema).not.toHaveProperty('temperature');
    expect(withoutSchema.output_config).toEqual({ effort: 'medium' });
  });

  it('응답의 실제 토큰 수를 usage 로 돌려준다', async () => {
    const create = vi.fn().mockResolvedValue(reply());

    const result = await new AnthropicChatLlm(clientWith(create), retryManager).complete(request);

    expect(result).toEqual({
      content: '{"verdict":"pending"}',
      usage: { promptTokens: 120, completionTokens: 30 },
    });
  });

  it('timeoutMs 를 주면 요청 옵션 timeout 으로 넘긴다', async () => {
    const create = vi.fn().mockResolvedValue(reply());

    await new AnthropicChatLlm(clientWith(create), retryManager).complete({ ...request, timeoutMs: 10_000 });

    expect(create.mock.calls[0]![1]).toEqual({ timeout: 10_000 });
  });

  it('출력 상한에서 잘리면 상한을 말하는 오류로 throw 한다', async () => {
    const truncated = new AnthropicChatLlm(
      clientWith(vi.fn().mockResolvedValue(reply({ stop_reason: 'max_tokens', content: [] }))),
      retryManager,
    );

    await expect(truncated.complete(request)).rejects.toThrow('max_tokens');
  });

  it('재시도: 연결 오류와 5xx(529 포함)만, 429 와 4xx 는 다시 보내지 않는다', () => {
    const apiError = (status: number) => Object.assign(Object.create(Anthropic.APIError.prototype), { status, message: 'x' });
    const connection = Object.assign(Object.create(Anthropic.APIConnectionError.prototype), { message: 'Connection error.' });

    expect([500, 529, 503].map((s) => isRetryableAnthropicError(apiError(s)))).toEqual([true, true, true]);
    expect([429, 400, 401].map((s) => isRetryableAnthropicError(apiError(s)))).toEqual([false, false, false]);
    expect(isRetryableAnthropicError(connection)).toBe(true);
    expect(isRetryableAnthropicError(new Error('429 rate limit'))).toBe(false);
  });

  it('오프라인 엄격 모드면 키가 있어도 만들지 않는다', () => {
    const saved = { key: mementoConfig.anthropicApiKey, offline: mementoConfig.offlineStrict };
    try {
      mementoConfig.anthropicApiKey = 'k';
      mementoConfig.offlineStrict = true;
      expect(createAnthropicChatLlm()).toBeNull();
      mementoConfig.offlineStrict = false;
      expect(createAnthropicChatLlm()).toBeInstanceOf(AnthropicChatLlm);
    } finally {
      mementoConfig.anthropicApiKey = saved.key;
      mementoConfig.offlineStrict = saved.offline;
    }
  });

  it('거절과 빈 응답은 throw 한다', async () => {
    const refusal = new AnthropicChatLlm(clientWith(vi.fn().mockResolvedValue(reply({ stop_reason: 'refusal' }))), retryManager);
    const empty = new AnthropicChatLlm(clientWith(vi.fn().mockResolvedValue(reply({ content: [] }))), retryManager);

    await expect(refusal.complete(request)).rejects.toThrow('refusal');
    await expect(empty.complete(request)).rejects.toThrow('비었습니다');
  });

  it.each([
    ['schema_enforcement_failed', reply()],
    ['schema_enforcement_failed', reply({ content: [] })],
    ['model_context_window_exceeded', reply()],
  ] as const)('stop_reason %s 은 실패로 세고 까닭을 남긴다', async (stopReason, response) => {
    record.mockClear();
    const llm = new AnthropicChatLlm(clientWith(vi.fn().mockResolvedValue({ ...response, stop_reason: stopReason })), retryManager);

    const error = await llm.complete(request).catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(`stop_reason: ${stopReason}`);
    expect(classifyLlmAttemptOutcome(error)).toBe('failure');
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]![0]).toMatchObject({
      outcome: 'failure',
      failureReason: stopReason,
      inputTokens: 120,
      outputTokens: 30,
    });
  });

  it('end_turn 이면 성공으로 세고 failureReason 을 남기지 않는다', async () => {
    record.mockClear();
    const llm = new AnthropicChatLlm(clientWith(vi.fn().mockResolvedValue(reply())), retryManager);

    await llm.complete(request);

    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]![0]).toMatchObject({ outcome: 'success', inputTokens: 120, outputTokens: 30 });
    expect(record.mock.calls[0]![0]).not.toHaveProperty('failureReason');
  });

  it('입력 때문에 생긴 stop_reason 만 supersede 판정에서 parse_failed 로 센다', async () => {
    const old = { id: 'a', content: 'x' } as never;
    const llmWith = (stopReason: string) =>
      new AnthropicChatLlm(clientWith(vi.fn().mockResolvedValue(reply({ stop_reason: stopReason }))), retryManager);

    expect(await judgeSupersedePair(llmWith('schema_enforcement_failed'), 'claude-haiku-5-5', old, old)).toEqual({
      kind: 'failed',
      reason: 'parse_failed',
    });
    expect(await judgeSupersedePair(llmWith('model_context_window_exceeded'), 'claude-haiku-5-5', old, old)).toEqual({
      kind: 'failed',
      reason: 'parse_failed',
    });
    expect(await judgeSupersedePair(llmWith('some_new_reason'), 'claude-haiku-5-5', old, old)).toEqual({
      kind: 'failed',
      reason: 'llm_failed',
    });
    expect(await judgeSupersedePair(llmWith('max_tokens'), 'claude-haiku-5-5', old, old)).toEqual({
      kind: 'failed',
      reason: 'llm_failed',
    });
  });
});
