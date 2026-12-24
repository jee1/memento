import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_BATCH_BYTES,
  MAX_REQUESTS_PER_BATCH,
  estimateInputTokens,
  runBatches,
  type BatchAnswer,
  type BatchApi,
  type BatchRequest,
} from './longmemeval-qa-claude.js';

type Result = Anthropic.Messages.Batches.MessageBatchIndividualResponse;
type Created = Anthropic.Messages.Batches.BatchCreateParams;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function statePath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lme-batch-'));
  dirs.push(dir);
  return join(dir, 'answer-batches.top10.json');
}

function succeeded(customId: string, text: string): Result {
  return {
    custom_id: customId,
    result: {
      type: 'succeeded',
      message: {
        content: [{ type: 'text', text }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 2 },
      },
    },
  } as unknown as Result;
}

/** 실제 API 를 부르지 않는 가짜. 보낸 배치를 기록하고, 끝나기 전 poll 횟수와 결과를 정해 둔다. */
function fakeApi(
  options: {
    pendingPolls?: number;
    results?: (created: Created | undefined, id: string) => Result[] | undefined;
    failCreateAt?: number;
    retrieveErrors?: unknown[];
    prefix?: string;
  } = {},
) {
  const prefix = options.prefix ?? 'batch';
  const created: Created[] = [];
  const polls: string[] = [];
  const api: BatchApi = {
    async create(params) {
      if (options.failCreateAt === created.length) throw new Error('create failed');
      created.push(params);
      return { id: `${prefix}_${created.length}` };
    },
    async retrieve(id) {
      polls.push(id);
      const error = options.retrieveErrors?.shift();
      if (error) throw error;
      const ended = polls.filter((polled) => polled === id).length > (options.pendingPolls ?? 0);
      return {
        processing_status: ended ? 'ended' : 'in_progress',
        request_counts: { processing: ended ? 0 : 1, succeeded: 0, errored: 0, canceled: 0, expired: 0 },
      };
    },
    async results(id) {
      const batch = id.startsWith(`${prefix}_`) ? created[Number(id.split('_')[1]) - 1] : undefined;
      const list =
        options.results?.(batch, id) ??
        (batch?.requests ?? []).map((request) => succeeded(request.custom_id, `answer ${request.custom_id}`));
      return (async function* () {
        yield* list;
      })();
    },
  };
  return { api, created, polls };
}

function requests(count: number, promptLength = 100): Array<BatchRequest<{ sha: string }>> {
  return Array.from({ length: count }, (_, index) => ({
    questionId: `q${index}`,
    prompt: 'x'.repeat(promptLength),
    maxTokens: 8_000,
    meta: { sha: `sha${index}` },
  }));
}

async function run(api: BatchApi, path: string, items: Array<BatchRequest<{ sha: string }>>, maxInputTokens: number) {
  const answers: Array<BatchAnswer<{ sha: string }>> = [];
  const sleeps: number[] = [];
  const failures = await runBatches({
    api,
    model: 'claude-haiku-5-5',
    requests: items,
    statePath: path,
    maxInputTokens,
    onResult: (answer) => {
      if (answer.text.length === 0) throw new Error('empty');
      answers.push(answer);
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  return { failures, answers, sleeps };
}

describe('longmemeval-qa Message Batches runner', () => {
  it('does not start when the estimated input is over the limit and no larger limit is given', async () => {
    const { api, created } = fakeApi();
    const items = requests(10, 1_000);
    const path = statePath();
    expect(estimateInputTokens(items)).toBe(5_000);
    await expect(run(api, path, items, 4_999)).rejects.toThrow(/--max-input-tokens/);
    expect(created).toHaveLength(0);
    expect(existsSync(path)).toBe(false);
  });

  it('sends every pending request in batches that stay within the request and byte limits', async () => {
    const { api, created } = fakeApi({ pendingPolls: 2 });
    // 한 요청이 상한의 0.4 쯤이라 두 개씩 묶인다.
    const items = requests(5, Math.floor(MAX_BATCH_BYTES * 0.4));
    const { failures, answers, sleeps } = await run(api, statePath(), items, Number.MAX_SAFE_INTEGER);
    expect(failures).toBe(0);
    expect(created.length).toBe(3);
    for (const batch of created) {
      expect(batch.requests.length).toBeLessThanOrEqual(MAX_REQUESTS_PER_BATCH);
      expect(Buffer.byteLength(JSON.stringify(batch))).toBeLessThanOrEqual(MAX_BATCH_BYTES + 64);
    }
    expect(created.flatMap((batch) => batch.requests.map((request) => request.custom_id))).toEqual(items.map((item) => item.questionId));
    expect(created[0]!.requests[0]!.params).toMatchObject({
      model: 'claude-haiku-5-5',
      max_tokens: 8_000,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'medium' },
    });
    expect(answers.map((answer) => answer.questionId).sort()).toEqual(items.map((item) => item.questionId).sort());
    expect(sleeps).toEqual(Array(6).fill(60_000));
  });

  it('matches shuffled results by custom_id and keeps the meta saved at submission', async () => {
    const { api } = fakeApi({
      results: (batch) => [...(batch?.requests ?? [])].reverse().map((request) => succeeded(request.custom_id, `answer ${request.custom_id}`)),
    });
    const path = statePath();
    const { answers } = await run(api, path, requests(3), 1_000);
    expect(answers.map((answer) => [answer.questionId, answer.meta.sha, answer.text])).toEqual([
      ['q2', 'sha2', 'answer q2'],
      ['q1', 'sha1', 'answer q1'],
      ['q0', 'sha0', 'answer q0'],
    ]);
    expect(existsSync(path)).toBe(false);
  });

  it('resumes saved batches instead of sending them again, then sends only what they did not cover', async () => {
    const big = Math.floor(MAX_BATCH_BYTES * 0.6);
    const first = fakeApi({ failCreateAt: 1 });
    const path = statePath();
    await expect(run(first.api, path, requests(2, big), Number.MAX_SAFE_INTEGER)).rejects.toThrow('create failed');
    expect(first.created).toHaveLength(1);
    expect(JSON.parse(readFileSync(path, 'utf8')).batches.map((batch: { id: string }) => batch.id)).toEqual(['batch_1']);

    // 다시 실행: 저장된 batch_1 을 받고(q0 을 다시 보내지 않는다), 보내지 못한 q1 만 새 배치로 보낸다.
    const second = fakeApi({ prefix: 'retry', results: (_, id) => (id === 'batch_1' ? [succeeded('q0', 'answer q0')] : undefined) });
    const { failures, answers } = await run(second.api, path, requests(2, big), Number.MAX_SAFE_INTEGER);
    expect(second.created.map((batch) => batch.requests.map((request) => request.custom_id))).toEqual([['q1']]);
    expect(second.polls).toEqual(['batch_1', 'retry_1']);
    expect(failures).toBe(0);
    expect(answers.map((answer) => [answer.questionId, answer.meta.sha])).toEqual([
      ['q0', 'sha0'],
      ['q1', 'sha1'],
    ]);
    expect(existsSync(path)).toBe(false);
  });

  it('counts errored, expired, rejected and missing results as failures so a rerun sends them again', async () => {
    const { api } = fakeApi({
      results: () => [
        succeeded('q0', 'answer q0'),
        { custom_id: 'q1', result: { type: 'errored', error: { type: 'error', error: { type: 'overloaded_error', message: '' } } } } as unknown as Result,
        { custom_id: 'q2', result: { type: 'expired' } } as Result,
        succeeded('q3', ''),
      ],
    });
    const { failures, answers } = await run(api, statePath(), requests(5), 1_000);
    expect(answers.map((answer) => answer.questionId)).toEqual(['q0']);
    expect(failures).toBe(4);
  });

  it('keeps polling through connection errors and 5xx, but stops on 429 without retrying', async () => {
    const transient = fakeApi({
      retrieveErrors: [new Anthropic.APIConnectionError({ message: 'reset' }), Anthropic.APIError.generate(503, undefined, 'down', new Headers())],
    });
    const { failures, sleeps } = await run(transient.api, statePath(), requests(2), 1_000);
    expect(failures).toBe(0);
    expect(transient.polls).toEqual(['batch_1', 'batch_1', 'batch_1']);
    expect(sleeps).toHaveLength(2);

    const limited = fakeApi({ retrieveErrors: [Anthropic.APIError.generate(429, undefined, 'rate limited', new Headers())] });
    const path = statePath();
    await expect(run(limited.api, path, requests(2), 1_000)).rejects.toThrow('rate limited');
    expect(limited.polls).toEqual(['batch_1']);
    expect(existsSync(path)).toBe(true);
  });

  it('keeps the state file and says to rerun when reading results hits a transient error', async () => {
    const { api } = fakeApi();
    const path = statePath();
    api.results = async () => {
      throw new Anthropic.APIConnectionError({ message: 'reset' });
    };
    await expect(run(api, path, requests(2), 1_000)).rejects.toThrow(/rerun to resume .*do not delete it/);
    expect(existsSync(path)).toBe(true);
  });

  it('refuses question ids that are not valid batch custom_ids before sending', async () => {
    const { api, created } = fakeApi();
    const items = [{ questionId: 'bad id', prompt: 'x', maxTokens: 1, meta: { sha: '' } }];
    await expect(run(api, statePath(), items, 1_000)).rejects.toThrow(/custom_id/);
    expect(created).toHaveLength(0);
  });

  it('counts a succeeded result whose stop_reason is schema_enforcement_failed as a failure', async () => {
    const { api } = fakeApi({
      results: () => [
        {
          ...succeeded('q0', 'answer q0'),
          result: {
            type: 'succeeded',
            message: {
              ...succeeded('q0', 'answer q0').result.message,
              stop_reason: 'schema_enforcement_failed',
            },
          },
        },
        succeeded('q1', 'answer q1'),
      ],
    });
    const { failures, answers } = await run(api, statePath(), requests(2), 1_000);
    expect(failures).toBe(1);
    expect(answers.map((answer) => answer.questionId)).toEqual(['q1']);
  });
});
