/**
 * LongMemEval-S 정답률 측정(#1857)의 Claude 호출. Message Batches API 로만 보낸다(#1895).
 * 배치는 Messages API 의 분당 한도(RPM, ITPM, OTPM)와 ramp 한도를 쓰지 않아 같은 키를 쓰는 운영 호출을 막지 않는다.
 * 제출한 배치 id 는 상태 파일에 먼저 쓰고, 다시 실행하면 새로 보내지 않고 그 배치를 이어 받는다.
 * 실패 로그에는 문항 id 와 결과 종류만 남기고 문항, 답 원문은 남기지 않는다.
 */
import Anthropic from '@anthropic-ai/sdk';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { CallUsage } from './longmemeval-qa-protocol.js';

/** 기본 상한. 상위 10개 문맥 500문항 답 생성(실측 2,297만 토큰)은 명시 인자 없이 시작하지 않는다. */
export const DEFAULT_MAX_INPUT_TOKENS = 5_000_000;
/** 문서 한도는 100,000건, 256 MB. 한 POST 를 작게 두려고 바이트는 더 낮게 자른다. */
export const MAX_REQUESTS_PER_BATCH = 100_000;
export const MAX_BATCH_BYTES = 32 * 1024 * 1024;
const POLL_INTERVAL_MS = 60_000;
const CUSTOM_ID = /^[a-zA-Z0-9_-]{1,64}$/;

export interface BatchRequest<M> {
  questionId: string;
  prompt: string;
  maxTokens: number;
  /** 결과 행에 넣을 제출 시점 값(문맥 hash 등). 상태 파일에 함께 저장한다. */
  meta: M;
}

export interface BatchAnswer<M> {
  questionId: string;
  meta: M;
  text: string;
  stop_reason: string | null;
  usage: CallUsage;
}

/** client.messages.batches 중 쓰는 부분. 시험은 가짜를 넣는다. */
export interface BatchApi {
  create(params: Anthropic.Messages.Batches.BatchCreateParams): Promise<{ id: string }>;
  retrieve(id: string): Promise<{ processing_status: string; request_counts: Anthropic.Messages.Batches.MessageBatchRequestCounts }>;
  results(id: string): Promise<AsyncIterable<Anthropic.Messages.Batches.MessageBatchIndividualResponse>>;
}

interface SavedBatch<M> {
  id: string;
  items: Array<{ questionId: string; meta: M }>;
}

interface BatchState<M> {
  model: string;
  batches: Array<SavedBatch<M>>;
}

export interface RunBatchesOptions<M> {
  /** 기본은 SDK 자동 재시도를 끈 실제 클라이언트. create 나 poll 이 실패하면 멈추고, 다시 실행하면 상태 파일로 이어 받는다. */
  api?: BatchApi;
  model: string;
  requests: Array<BatchRequest<M>>;
  statePath: string;
  maxInputTokens: number;
  onResult: (answer: BatchAnswer<M>) => void;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
}

/**
 * ponytail: 글자 수 / 2 어림. 2026-11-29 실측은 약 2.26자당 1토큰(상위 10개 문항당 45,933 토큰)이라 조금 크게 센다.
 * 상한 판단용이다. 정확한 값이 필요하면 count_tokens 로 바꾼다.
 */
export function estimateInputTokens(requests: Array<{ prompt: string }>): number {
  return requests.reduce((sum, request) => sum + Math.ceil(request.prompt.length / 2), 0);
}

function batchRequest(model: string, request: BatchRequest<unknown>): Anthropic.Messages.Batches.BatchCreateParams.Request {
  // 운영 어댑터(AnthropicChatLlm)와 같은 설정: temperature 없음, thinking adaptive, effort medium.
  return {
    custom_id: request.questionId,
    params: {
      model,
      max_tokens: request.maxTokens,
      messages: [{ role: 'user', content: request.prompt }],
      thinking: { type: 'adaptive' },
      output_config: { effort: 'medium' },
    },
  };
}

/** 요청 수와 본문 바이트 상한 안에서 앞에서부터 나눈다. */
export function planBatches<M>(model: string, requests: Array<BatchRequest<M>>): Array<Array<BatchRequest<M>>> {
  const chunks: Array<Array<BatchRequest<M>>> = [];
  let current: Array<BatchRequest<M>> = [];
  let bytes = 0;
  for (const request of requests) {
    const size = Buffer.byteLength(JSON.stringify(batchRequest(model, request)));
    if (size > MAX_BATCH_BYTES) {
      throw new Error(`${request.questionId}: one request is ${size} bytes, over the batch limit`);
    }
    if (current.length > 0 && (current.length >= MAX_REQUESTS_PER_BATCH || bytes + size > MAX_BATCH_BYTES)) {
      chunks.push(current);
      current = [];
      bytes = 0;
    }
    current.push(request);
    bytes += size;
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

function readState<M>(path: string): BatchState<M> | undefined {
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as BatchState<M>) : undefined;
}

function writeState<M>(path: string, state: BatchState<M>): void {
  writeFileSync(path, `${JSON.stringify(state)}\n`, 'utf8');
}

async function submit<M>(options: RunBatchesOptions<M>, api: BatchApi, log: (message: string) => void): Promise<BatchState<M>> {
  const { requests, model, maxInputTokens } = options;
  const invalid = requests.find((request) => !CUSTOM_ID.test(request.questionId));
  if (invalid) {
    throw new Error(`question id ${JSON.stringify(invalid.questionId)} is not a valid batch custom_id`);
  }
  const estimate = estimateInputTokens(requests);
  log(
    `${requests.length} requests, estimated input ${estimate} tokens (limit ${maxInputTokens}). ` +
      'Message Batches: not counted against the Messages API per-minute limits; most batches end within 1 hour, at most 24 hours.',
  );
  if (estimate > maxInputTokens) {
    throw new Error(
      `estimated input ${estimate} tokens is over the limit ${maxInputTokens}; pass --max-input-tokens <n> to send it`,
    );
  }
  const state: BatchState<M> = { model, batches: [] };
  for (const chunk of planBatches(model, requests)) {
    const batch = await api.create({ requests: chunk.map((request) => batchRequest(model, request)) });
    // 다음 create 나 poll 이 실패해도 이미 보낸 배치는 다시 보내지 않도록 바로 쓴다.
    state.batches.push({ id: batch.id, items: chunk.map((request) => ({ questionId: request.questionId, meta: request.meta })) });
    writeState(options.statePath, state);
    log(`submitted batch ${batch.id} with ${chunk.length} requests`);
  }
  return state;
}

/**
 * 남은 요청을 배치로 보내고 끝날 때까지 기다려 성공 결과를 onResult 로 넘긴다. 실패 건수를 돌려준다.
 * 빈 출력과 max_tokens 로 잘린 출력은 실패로 센다.
 * 상태 파일이 있으면 새로 보내지 않고 저장된 배치만 받는다. 남은 문항은 다시 실행해 보낸다.
 */
export async function runBatches<M>(options: RunBatchesOptions<M>): Promise<number> {
  const api = options.api ?? new Anthropic({ maxRetries: 0 }).messages.batches;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const log = options.log ?? (() => undefined);
  const saved = readState<M>(options.statePath);
  if (saved && saved.model !== options.model) {
    throw new Error(`saved batches in ${options.statePath} use model ${saved.model}; rerun with --model ${saved.model}`);
  }
  if (!saved && options.requests.length === 0) {
    return 0;
  }
  if (saved) {
    log(`resuming ${saved.batches.length} saved batches; rerun afterwards to send the rest`);
  }
  const state = saved ?? (await submit(options, api, log));
  let failures = 0;
  for (const batch of state.batches) {
    for (;;) {
      const status = await api.retrieve(batch.id);
      if (status.processing_status === 'ended') {
        break;
      }
      const counts = status.request_counts;
      log(`batch ${batch.id} ${status.processing_status}: ${counts.processing} processing, ${counts.succeeded} succeeded`);
      await sleep(POLL_INTERVAL_MS);
    }
    const items = new Map(batch.items.map((item) => [item.questionId, item]));
    for await (const entry of await api.results(batch.id)) {
      const item = items.get(entry.custom_id);
      if (!item) {
        throw new Error(`batch ${batch.id} returned unknown custom_id ${entry.custom_id}`);
      }
      items.delete(entry.custom_id);
      const result = entry.result;
      if (result.type !== 'succeeded') {
        failures++;
        log(`failed ${item.questionId}: ${result.type === 'errored' ? `errored ${result.error.error.type}` : result.type}`);
        continue;
      }
      const text = result.message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('');
      try {
        if (result.message.stop_reason === 'max_tokens' || text.trim().length === 0) {
          throw new Error('output empty or truncated');
        }
        options.onResult({
          questionId: item.questionId,
          meta: item.meta,
          text,
          stop_reason: result.message.stop_reason,
          usage: { input_tokens: result.message.usage.input_tokens, output_tokens: result.message.usage.output_tokens },
        });
      } catch (error) {
        failures++;
        log(`failed ${item.questionId}: ${(error as Error).message}`);
      }
    }
    failures += items.size;
    for (const questionId of items.keys()) {
      log(`failed ${questionId}: no result`);
    }
  }
  rmSync(options.statePath, { force: true });
  return failures;
}
