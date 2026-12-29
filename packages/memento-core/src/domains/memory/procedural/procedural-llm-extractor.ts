/**
 * LLM 기반 Procedural Memory 추출기
 * Reflexion 결과를 LLM으로 구조화 추출하고, 실패 시 null을 반환하여 규칙 기반 fallback을 유도한다.
 */

import { redactStructured } from '@memento/agent-integration';
import { logger } from '../../../shared/utils/logger.js';
import { mementoConfig } from '../../../shared/config/index.js';
import { attachmentTextMayLeave, holdsAttachmentLines } from '../../../shared/utils/attachment-egress.js';
import {
  resolveBoundLlmProvider,
  resolveLlmModel,
  resolveLlmProvider,
} from '../../../shared/config/llm-model-resolver.js';
import type { IProceduralMemoryExtractor, ExtractedProceduralMemory, ReflectionNotes } from './procedural-memory-extractor.types.js';
import type { FailureEvent } from '../../../shared/types/failure-event.js';
import { LLMClientInitializer } from '../../../shared/services/llm-client-initializer.js';
import { RetryManager } from '../../../shared/utils/retry-manager.js';
import type { RetryConfig } from '../../../shared/utils/retry-manager.js';
import { getRetryOptions } from '../../../shared/config/retry-options-loader.js';
import OpenAI from 'openai';
import { classifyLlmAttemptOutcome, coerceUsageField } from '../../../shared/services/llm-usage/llm-usage-classify.js';
import {
  recordLlmUsageAttempt,
  recordLlmUsageLogicalFinal,
} from '../../../shared/services/llm-usage/llm-usage-recorder.js';
import { runWithLlmUsageLogicalContext } from '../../../shared/services/llm-usage/llm-usage-logical-context.js';
import { createAnthropicChatLlm } from '../../../shared/services/chat-llm/anthropic-chat-llm.js';
import type { ChatLlmMessage } from '../../../shared/services/chat-llm/chat-llm-port.js';

type ConcreteLlmProvider = 'openai' | 'gemini' | 'ollama';

function pickProceduralProvider(
  requested: 'openai' | 'gemini' | 'ollama' | 'auto',
  availability: Record<ConcreteLlmProvider, boolean>
): ConcreteLlmProvider | null {
  const order: ConcreteLlmProvider[] =
    requested === 'auto'
      ? ['openai', 'gemini', 'ollama']
      : requested === 'openai'
        ? ['openai', 'gemini', 'ollama']
        : requested === 'gemini'
          ? ['gemini', 'openai', 'ollama']
          : ['ollama', 'openai', 'gemini'];
  return order.find((provider) => availability[provider]) ?? null;
}

const SYSTEM_PROMPT = `Reflexion 결과에서 절차적 기억(workflow, skill, steps, trigger_conditions)만 추출한다.
다른 설명 없이 아래 JSON 형태 한 개만 출력한다.
필드가 없으면 null 또는 빈 문자열을 사용한다.

예시: {"workflow_name":"...","skill_name":"...","steps":"[...]","trigger_conditions":"{...}","task_goal":"..."}`;

const NULLABLE_STRING = { anyOf: [{ type: 'string' }, { type: 'null' }] };
/** #1840: anthropic 구조화 출력용. 필드 뜻은 SYSTEM_PROMPT, 해석은 parseResponse 가 맡는다. */
const PROCEDURAL_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    workflow_name: NULLABLE_STRING,
    skill_name: NULLABLE_STRING,
    steps: NULLABLE_STRING,
    trigger_conditions: NULLABLE_STRING,
    task_goal: NULLABLE_STRING,
  },
  required: ['workflow_name', 'skill_name', 'steps', 'trigger_conditions', 'task_goal'],
  additionalProperties: false,
};

/**
 * 실패한 호출이 첨부를 넣거나 첨부 글을 옮겨 적은 것인가 (#1937). task_goal 과 오류 글은 그대로 모델로 가는데,
 * 첨부를 넣은 호출의 task_goal 에는 머리 줄 없이 옮긴 글이 섞이기도 해서 그런 호출은 통째로 보내지 않는다.
 */
function carriesAttachmentText(notes: ReflectionNotes | Record<string, unknown>, event: FailureEvent | undefined): boolean {
  if (attachmentTextMayLeave()) {
    return false;
  }
  const params = event?.context?.params as Record<string, unknown> | undefined;
  return (
    params?.attachments != null ||
    holdsAttachmentLines(JSON.stringify([notes, event?.original_task, event?.error_message, params]))
  );
}

interface LlmProceduralExtractorOptions {
  /** 테스트용: 주입 시 실제 LLM 호출 없이 이 함수로 응답 대체 */
  completion?: (messages: Array<{ role: string; content: string }>) => Promise<string>;
}

/**
 * LLM을 사용해 reflection_notes에서 ExtractedProceduralMemory를 추출한다.
 * 파싱/네트워크 실패 시 null을 반환하여 호출자가 규칙 기반 fallback을 사용할 수 있게 한다.
 */
export class LlmProceduralExtractor implements IProceduralMemoryExtractor {
  private readonly completionFn?: (messages: Array<{ role: string; content: string }>) => Promise<string>;
  private readonly retryManager: RetryManager;
  private initResult: Awaited<ReturnType<LLMClientInitializer['initialize']>> | null = null;
  private initPromise: Promise<Awaited<ReturnType<LLMClientInitializer['initialize']>>> | null = null;

  constructor(options?: LlmProceduralExtractorOptions) {
    this.completionFn = options?.completion;
    const retryOptions = getRetryOptions();
    const retryConfig: RetryConfig = {
      maxAttempts: retryOptions.external_api.maxAttempts,
      baseDelay: retryOptions.external_api.baseDelay
    };
    this.retryManager = new RetryManager(retryConfig);
  }

  async extract(
    notes: ReflectionNotes | Record<string, unknown>,
    event?: FailureEvent
  ): Promise<ExtractedProceduralMemory | null> {
    if (carriesAttachmentText(notes, event)) {
      logger.info('Procedural LLM 추출 건너뜀 (첨부 글은 모델에 보내지 않음), fallback 사용');
      return null;
    }
    return runWithLlmUsageLogicalContext('procedural_extraction', null, async () => {
      const { messages, masked } = this.buildMessages(notes, event);
      let provider: string | null = null;
      let model: string | null = null;
      let raw: string;
      try {
        if (this.completionFn) {
          raw = await this.completionFn(messages);
        } else {
          const llm = await this.callLLM(messages);
          raw = llm.raw;
          provider = llm.provider;
          model = llm.model;
        }
      } catch (err) {
        recordLlmUsageLogicalFinal({
          finalPath: 'deferred',
          finalReason: 'llm_failed',
          provider,
          model,
        });
        logger.warn('Procedural LLM 추출 실패, fallback 사용', {
          error: err instanceof Error ? err.message : String(err)
        });
        return null;
      }
      const parsed = this.parseResponse(raw);
      if (!parsed) {
        recordLlmUsageLogicalFinal({
          finalPath: 'deferred',
          finalReason: 'parse_failed',
          provider,
          model,
        });
        return null;
      }
      if (masked && JSON.stringify(parsed).includes('[REDACTED:')) {
        // 표식을 옮겨 적은 절차는 저장해도 그대로 따라 할 수 없다. 규칙 추출은 원문을 본다.
        recordLlmUsageLogicalFinal({
          finalPath: 'deferred',
          finalReason: 'masked_output',
          provider,
          model,
        });
        return null;
      }
      recordLlmUsageLogicalFinal({
        finalPath: 'llm',
        provider,
        model,
      });
      return parsed;
    });
  }

  private buildMessages(
    notes: ReflectionNotes | Record<string, unknown>,
    event?: FailureEvent
  ): { messages: Array<{ role: string; content: string }>; masked: boolean } {
    const payload: Record<string, unknown> = {
      reflection_notes: notes,
      ...(event && { event: { tool_name: event.tool_name, error_type: event.error_type, original_task: event.original_task } })
    };
    // 이름이 붙은 값까지 보려고 JSON 값으로 가린다. 한 번 풀어 toJSON 이 있는 값도 보내는 모양 그대로 본다.
    const original: unknown = JSON.parse(JSON.stringify(payload));
    const userContent = JSON.stringify(redactStructured(original), null, 2);
    return {
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: userContent }
      ],
      masked: userContent !== JSON.stringify(original, null, 2),
    };
  }

  private async callLLM(messages: Array<{ role: string; content: string }>): Promise<{
    raw: string;
    provider: string;
    model: string;
  }> {
    const requested = resolveLlmProvider('procedural');
    if (requested === 'anthropic') {
      return this.callAnthropic(messages);
    }
    if (!this.initPromise) {
      this.initPromise = new LLMClientInitializer().initialize();
    }
    const result = await this.initPromise;
    this.initResult = result;

    const timeoutMs = mementoConfig.proceduralLlmExtractorTimeoutMs ?? 10000;
    const actual = pickProceduralProvider(requested, {
      openai: result.openaiClient !== null,
      gemini: result.geminiClient !== null,
      ollama: result.initializedProviders.includes('ollama'),
    });

    if (actual === 'openai' && result.openaiClient) {
      const model = resolveLlmModel('openai', 'procedural', mementoConfig, {
        boundProvider: resolveBoundLlmProvider('procedural', this.initResult?.preferredProvider ?? null),
      });
      const raw = await this.callOpenAI(result.openaiClient, messages, timeoutMs);
      return { raw, provider: 'openai', model };
    }
    if (actual === 'gemini' && result.geminiClient) {
      const model = resolveLlmModel('gemini', 'procedural', mementoConfig, {
        boundProvider: resolveBoundLlmProvider('procedural', this.initResult?.preferredProvider ?? null),
      });
      const raw = await this.callGemini(result.geminiClient, messages, timeoutMs);
      return { raw, provider: 'gemini', model };
    }
    if (actual === 'ollama') {
      const model = resolveLlmModel('ollama', 'procedural', mementoConfig, {
        boundProvider: resolveBoundLlmProvider('procedural', this.initResult?.preferredProvider ?? null),
      });
      const raw = await this.callOllama(messages, timeoutMs);
      return { raw, provider: 'ollama', model };
    }

    throw new Error('사용 가능한 LLM provider 없음');
  }

  /** #1840: 다른 제공자 클라이언트를 만들지 않는다. 키가 없거나 실패하면 throw 해서 호출자가 규칙 추출로 간다. */
  private async callAnthropic(
    messages: Array<{ role: string; content: string }>,
  ): Promise<{ raw: string; provider: string; model: string }> {
    const port = createAnthropicChatLlm();
    if (!port) {
      throw new Error('LLM_PROVIDER 가 anthropic 인데 ANTHROPIC_API_KEY 가 없다');
    }
    const model = resolveLlmModel('anthropic', 'procedural', mementoConfig, { boundProvider: 'anthropic' });
    const result = await port.complete({
      model,
      messages: messages as ChatLlmMessage[],
      temperature: 0.3,
      // thinking 토큰이 상한에 들어간다(anthropic-chat-llm.ts).
      maxOutputTokens: 4000,
      json: true,
      jsonSchema: PROCEDURAL_SCHEMA,
      timeoutMs: mementoConfig.proceduralLlmExtractorTimeoutMs ?? 10000,
    });
    return { raw: result.content, provider: 'anthropic', model };
  }

  private async callOpenAI(
    client: NonNullable<Awaited<ReturnType<LLMClientInitializer['initialize']>>['openaiClient']>,
    messages: Array<{ role: string; content: string }>,
    timeoutMs: number
  ): Promise<string> {
    const retryOptions = getRetryOptions();
    const model = resolveLlmModel('openai', 'procedural', mementoConfig, {
      boundProvider: resolveBoundLlmProvider('procedural', this.initResult?.preferredProvider ?? null),
    });
    let lastAttemptLatencyMs = 0;
    const res = await this.retryManager.retry(
      async () => {
        const startedAt = Date.now();
        try {
          const completion = await client.chat.completions.create({
            model,
            messages: messages as OpenAI.ChatCompletionMessageParam[],
            temperature: 0.3,
            max_tokens: 1024,
            response_format: { type: 'json_object' }
          }, { timeout: timeoutMs });
          lastAttemptLatencyMs = Math.max(0, Date.now() - startedAt);
          return completion;
        } catch (error) {
          lastAttemptLatencyMs = Math.max(0, Date.now() - startedAt);
          recordLlmUsageAttempt({
            provider: 'openai',
            model,
            outcome: classifyLlmAttemptOutcome(error),
            failureReason: error instanceof Error ? error.message.slice(0, 120) : String(error).slice(0, 120),
            attemptCoverage: 'full',
            inputTokens: 'unknown',
            outputTokens: 'unknown',
            latencyMs: lastAttemptLatencyMs,
          });
          throw error;
        }
      },
      {
        maxAttempts: retryOptions.external_api.maxAttempts,
        baseDelay: retryOptions.external_api.baseDelay,
        shouldRetry: (error: Error) => {
          const msg = error.message.toLowerCase();
          return msg.includes('network') || msg.includes('timeout') || msg.includes('rate limit') || msg.includes('503');
        }
      }
    );
    const content = res.choices[0]?.message?.content;
    if (!content) throw new Error('OpenAI 응답 내용 없음');
    const providerReported = res.usage != null;
    recordLlmUsageAttempt({
      provider: 'openai',
      model,
      outcome: 'success',
      attemptCoverage: 'full',
      inputTokens: coerceUsageField(res.usage?.prompt_tokens, providerReported),
      outputTokens: coerceUsageField(res.usage?.completion_tokens, providerReported),
      latencyMs: lastAttemptLatencyMs,
    });
    return content;
  }

  private async callGemini(
    client: NonNullable<Awaited<ReturnType<LLMClientInitializer['initialize']>>['geminiClient']>,
    messages: Array<{ role: string; content: string }>,
    timeoutMs: number
  ): Promise<string> {
    const retryOptions = getRetryOptions();
    const model = resolveLlmModel('gemini', 'procedural', mementoConfig, {
      boundProvider: resolveBoundLlmProvider('procedural', this.initResult?.preferredProvider ?? null),
    });
    return await this.retryManager.retry(
      async () => {
        const prompt = messages.map(m => `${m.role}: ${m.content}`).join('\n\n');
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
        const startedAt = Date.now();
        try {
          const gen = await client.models.generateContent({
            model,
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            config: { temperature: 0.3, maxOutputTokens: 1024, thinkingConfig: { thinkingBudget: 0 } },
          });
          const text = gen.text || '{}';
          const providerReported = gen.usageMetadata != null;
          recordLlmUsageAttempt({
            provider: 'gemini',
            model,
            outcome: 'success',
            attemptCoverage: 'full',
            inputTokens: coerceUsageField(gen.usageMetadata?.promptTokenCount, providerReported),
            outputTokens: coerceUsageField(gen.usageMetadata?.candidatesTokenCount, providerReported),
            latencyMs: Math.max(0, Date.now() - startedAt),
          });
          return text;
        } catch (error) {
          recordLlmUsageAttempt({
            provider: 'gemini',
            model,
            outcome: classifyLlmAttemptOutcome(error),
            failureReason: error instanceof Error ? error.message.slice(0, 120) : String(error).slice(0, 120),
            attemptCoverage: 'full',
            inputTokens: 'unknown',
            outputTokens: 'unknown',
            latencyMs: Math.max(0, Date.now() - startedAt),
          });
          throw error;
        } finally {
          clearTimeout(timeoutId);
        }
      },
      {
        maxAttempts: retryOptions.external_api.maxAttempts,
        baseDelay: retryOptions.external_api.baseDelay,
        shouldRetry: (error: Error) => {
          const msg = error.message.toLowerCase();
          return msg.includes('network error') || msg.includes('rate limit') || msg.includes('503');
        }
      }
    );
  }

  private async callOllama(
    messages: Array<{ role: string; content: string }>,
    timeoutMs: number
  ): Promise<string> {
    const retryOptions = getRetryOptions();
    const baseUrl = mementoConfig.ollamaBaseUrl || 'http://localhost:11434';
    const model = resolveLlmModel('ollama', 'procedural', mementoConfig, {
      boundProvider: resolveBoundLlmProvider('procedural', this.initResult?.preferredProvider ?? null),
    });
    const prompt = messages.map((m) => `${m.role}: ${m.content}`).join('\n\n');

    return await this.retryManager.retry(
      async () => {
        const startedAt = Date.now();
        try {
          const response = await fetch(`${baseUrl}/api/generate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model,
              prompt,
              stream: false,
              format: 'json',
              options: { temperature: 0.3 },
            }),
            signal: AbortSignal.timeout(timeoutMs),
          });
          if (!response.ok) {
            const err = new Error(`Ollama HTTP ${response.status}`);
            recordLlmUsageAttempt({
              provider: 'ollama',
              model,
              outcome: response.status === 429 ? 'rate_limited' : 'failure',
              failureReason: `http_${response.status}`,
              attemptCoverage: 'unknown',
              inputTokens: 'unknown',
              outputTokens: 'unknown',
              latencyMs: Math.max(0, Date.now() - startedAt),
            });
            throw err;
          }
          const payload = (await response.json()) as {
            response?: string;
            prompt_eval_count?: number;
            eval_count?: number;
          };
          if (!payload.response) {
            throw new Error('Ollama 응답 내용 없음');
          }
          const promptKnown = typeof payload.prompt_eval_count === 'number';
          const completionKnown = typeof payload.eval_count === 'number';
          recordLlmUsageAttempt({
            provider: 'ollama',
            model,
            outcome: 'success',
            attemptCoverage: 'unknown',
            inputTokens: promptKnown ? payload.prompt_eval_count! : 'unknown',
            outputTokens: completionKnown ? payload.eval_count! : 'unknown',
            latencyMs: Math.max(0, Date.now() - startedAt),
          });
          return payload.response;
        } catch (error) {
          if (!(error instanceof Error) || !error.message.startsWith('Ollama HTTP')) {
            recordLlmUsageAttempt({
              provider: 'ollama',
              model,
              outcome: classifyLlmAttemptOutcome(error),
              failureReason: error instanceof Error ? error.message.slice(0, 120) : String(error).slice(0, 120),
              attemptCoverage: 'unknown',
              inputTokens: 'unknown',
              outputTokens: 'unknown',
              latencyMs: Math.max(0, Date.now() - startedAt),
            });
          }
          throw error;
        }
      },
      {
        maxAttempts: retryOptions.external_api.maxAttempts,
        baseDelay: retryOptions.external_api.baseDelay,
        shouldRetry: (error: Error) => {
          const msg = error.message.toLowerCase();
          return msg.includes('network') || msg.includes('timeout') || msg.includes('503');
        },
      }
    );
  }

  /**
   * LLM 응답 문자열을 ExtractedProceduralMemory로 파싱.
   * 동작: 코드블록 제거 → JSON 파싱 → 필드 타입 정규화, 실패 시 null.
   */
  private parseResponse(raw: string): ExtractedProceduralMemory | null {
    try {
      let text = raw.trim();
      const codeBlock = text.match(/```(?:json)?\s*([\s\S]*?)```/);
      if (codeBlock && codeBlock[1] !== undefined) {
        text = codeBlock[1].trim();
      }
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const workflow_name = typeof parsed.workflow_name === 'string' ? parsed.workflow_name : undefined;
      const skill_name = typeof parsed.skill_name === 'string' ? parsed.skill_name : undefined;
      const steps = typeof parsed.steps === 'string' ? parsed.steps : (Array.isArray(parsed.steps) ? JSON.stringify(parsed.steps) : undefined);
      const trigger_conditions = typeof parsed.trigger_conditions === 'string' ? parsed.trigger_conditions : (parsed.trigger_conditions && typeof parsed.trigger_conditions === 'object' ? JSON.stringify(parsed.trigger_conditions) : undefined);
      const task_goal = typeof parsed.task_goal === 'string' ? parsed.task_goal : undefined;
      return { workflow_name, skill_name, steps, trigger_conditions, task_goal };
    } catch (err) {
      logger.debug('Procedural LLM 응답 파싱 실패', { rawPrefix: raw?.substring(0, 100), error: err });
      return null;
    }
  }
}
