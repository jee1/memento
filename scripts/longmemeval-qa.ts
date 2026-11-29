#!/usr/bin/env node
/**
 * LongMemEval-S 정답률 측정 (#1857).
 * retrieve: 운영 검색 경로(hybridSearchEngine.search)로 500문항(abstention 포함)의 상위 10개와 토큰 예산 안 주입분을 남긴다.
 * answer: 주입분을 공식 reader 프롬프트(flat-session, CoT)에 넣어 답을 만든다.
 * judge: 공식 evaluate_qa.py 의 유형별 판정 프롬프트로 판정하고 기존 판정 JSONL 형식으로 낸다.
 * report: 공식 print_qa_metrics.py 의 지표(유형별, 전체, 유형 평균, abstention)와 토큰, 비용을 낸다.
 * 문항, 대화, 답 원문은 --work-dir 파일에만 쓰고 stdout 에는 건수와 비율만 낸다.
 */
import Anthropic from '@anthropic-ai/sdk';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isMain, parseArgs as parseCliArgs } from './lib/cli.js';
import {
  adaptLongMemEvalS,
  type AgentMemoryBenchmarkDataset,
  type AgentMemoryTaskCase,
} from './agent-memory-benchmark-adapter.js';
import { evaluateRankedResults, selectWithinTokenBudget } from './agent-memory-benchmark.js';
import {
  parseBenchmarkEmbeddingProvider,
  runProductionRecallBenchmark,
} from './agent-memory-production-adapter.js';
import { aggregateJudgeResults, type LongMemEvalJudgeResult } from './longmemeval-validation.js';
import {
  buildJudgePrompt,
  buildReaderPrompt,
  costUsd,
  currentJudgements,
  parseJudgeLabel,
  sha256,
  summarizeJudgements,
  sumUsage,
  type CallUsage,
  type JudgeRow,
  type QuestionType,
} from './lib/longmemeval-qa-protocol.js';

const DEFAULT_MODEL = 'claude-haiku-5-5';
const READER_MAX_TOKENS = 8_000;
const JUDGE_MAX_TOKENS = 2_000;
const REQUEST_TIMEOUT_MS = 180_000;
const MAX_ATTEMPTS = 6;
const KNOWN_FLAGS = new Set([
  '--dataset',
  '--work-dir',
  '--model',
  '--concurrency',
  '--embedding',
  '--dataset-revision',
  '--context',
]);

interface RetrievalRow {
  question_id: string;
  abstention: boolean;
  ranked_ids: string[];
  injected_ids: string[];
  injected_token_estimate: number;
  latency_ms: number;
}

interface AnswerRow {
  question_id: string;
  hypothesis: string;
  model: string;
  stop_reason: string | null;
  usage: CallUsage;
}

interface SessionTurnSource {
  haystack_dates: string[];
}

interface Options {
  stage: 'retrieve' | 'answer' | 'judge' | 'report';
  datasetPath: string;
  workDir: string;
  model: string;
  concurrency: number;
  embedding: string;
  datasetRevision?: string;
  context: ContextArm;
}

/** budget: 상위 10개 중 토큰 예산 안 주입분(벤치마크 주입 지표와 같은 자르기). top10: 상위 10개 세션 전체(공식 reader topk_context 10). */
const CONTEXT_ARMS = ['budget', 'top10'] as const;
type ContextArm = (typeof CONTEXT_ARMS)[number];

function contextIds(row: RetrievalRow, arm: ContextArm): string[] {
  return arm === 'budget' ? row.injected_ids : row.ranked_ids;
}

function armPath(options: Options, name: string, extension: string): string {
  return join(options.workDir, `${name}.${options.context}.${extension}`);
}

function parseOptions(argv: string[]): Options {
  const [stage, ...rest] = argv;
  if (stage !== 'retrieve' && stage !== 'answer' && stage !== 'judge' && stage !== 'report') {
    throw new Error('Usage: longmemeval-qa.ts <retrieve|answer|judge|report> --dataset <path> --work-dir <dir>');
  }
  const values = new Map<string, string>();
  for (let index = 0; index < rest.length; index += 2) {
    const key = rest[index];
    const value = rest[index + 1];
    if (!key?.startsWith('--') || value === undefined) {
      throw new Error(`Invalid argument near ${key ?? '<end>'}`);
    }
    if (!KNOWN_FLAGS.has(key)) {
      throw new Error(`Unknown flag ${key}`);
    }
    values.set(key, value);
  }
  const datasetPath = values.get('--dataset');
  const workDir = values.get('--work-dir');
  if (!datasetPath || !workDir) {
    throw new Error('--dataset and --work-dir are required');
  }
  return {
    stage,
    datasetPath: resolve(datasetPath),
    workDir: resolve(workDir),
    model: values.get('--model') ?? DEFAULT_MODEL,
    concurrency: parseConcurrency(values.get('--concurrency') ?? '4'),
    embedding: values.get('--embedding') ?? 'minilm',
    datasetRevision: values.get('--dataset-revision'),
    context: parseContextArm(values.get('--context') ?? 'budget'),
  };
}

function parseConcurrency(value: string): number {
  const concurrency = Number(value);
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error('--concurrency must be a positive integer');
  }
  return concurrency;
}

function parseContextArm(value: string): ContextArm {
  if (!(CONTEXT_ARMS as readonly string[]).includes(value)) {
    throw new Error(`--context must be one of ${CONTEXT_ARMS.join(', ')}`);
  }
  return value as ContextArm;
}

function readJsonl<T>(path: string): T[] {
  if (!existsSync(path)) {
    return [];
  }
  const lines = readFileSync(path, 'utf8').split('\n').filter((line) => line.trim().length > 0);
  return lines.flatMap((line, index) => {
    try {
      return [JSON.parse(line) as T];
    } catch (error) {
      // 중단된 append 가 남긴 마지막 한 줄만 버린다. 중간 줄이 깨졌으면 멈춘다.
      // 파일에서도 지워야 다음 append 가 깨진 줄 뒤에 붙지 않는다.
      if (index < lines.length - 1) {
        throw error;
      }
      writeFileSync(path, lines.slice(0, -1).map((kept) => `${kept}\n`).join(''));
      log(`removed truncated last line of ${path}`);
      return [];
    }
  });
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function log(message: string): void {
  process.stderr.write(`[longmemeval-qa] ${message}\n`);
}

function gitSha(): string {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

async function retrieve(options: Options, dataset: AgentMemoryBenchmarkDataset): Promise<void> {
  const taskCases = dataset.taskCases ?? [];
  const relevantById = new Map(dataset.queries.map((query) => [query.id, query.relevantIds]));
  const allQueries = taskCases.map((testCase) => ({
    id: testCase.id,
    scopeId: testCase.id,
    query: testCase.question,
    relevantIds: relevantById.get(testCase.id) ?? [],
    targetSessionIds: testCase.requiredEvidenceSessionIds,
  }));
  const run = await runProductionRecallBenchmark(
    { ...dataset, queries: allQueries },
    dataset.manifest.top_k,
    parseBenchmarkEmbeddingProvider(options.embedding),
  );
  const abstentionIds = new Set(taskCases.filter((testCase) => testCase.abstention).map((testCase) => testCase.id));
  const rows: RetrievalRow[] = run.evaluations.map((evaluation) => {
    const injected = selectWithinTokenBudget(evaluation.ranked, dataset.manifest.token_budget);
    return {
      question_id: evaluation.queryId,
      abstention: abstentionIds.has(evaluation.queryId),
      ranked_ids: evaluation.ranked.map((document) => document.id),
      injected_ids: injected.map((document) => document.id),
      injected_token_estimate: injected.reduce((sum, document) => sum + document.tokenEstimate, 0),
      latency_ms: evaluation.latencyMs,
    };
  });
  writeFileSync(join(options.workDir, 'retrieval.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  const scored = run.evaluations.filter((evaluation) => !abstentionIds.has(evaluation.queryId));
  const metrics = evaluateRankedResults(scored, dataset.manifest.top_k, dataset.manifest.token_budget);
  const withGold = scored.filter((evaluation) => evaluation.relevantIds.length > 0);
  const injectedRecall = withGold.reduce((sum, evaluation) => {
    const injected = new Set(
      selectWithinTokenBudget(evaluation.ranked, dataset.manifest.token_budget).map((document) => document.id),
    );
    return sum + evaluation.relevantIds.filter((id) => injected.has(id)).length / evaluation.relevantIds.length;
  }, 0) / Math.max(1, withGold.length);
  const summary = {
    git_sha: gitSha(),
    dataset_revision: dataset.manifest.source_revision,
    question_count: rows.length,
    abstention_count: abstentionIds.size,
    top_k: dataset.manifest.top_k,
    token_budget: dataset.manifest.token_budget,
    embedding: run.embedding,
    production_path: run.production_path,
    ranking_version: run.ranking_version,
    non_abstention: {
      query_count: metrics.query_count,
      recall_at_10: metrics.recall_at_10,
      mrr: metrics.mrr,
      injected_recall: injectedRecall,
      injected_tokens_mean: metrics.injected_tokens.mean,
    },
    injected_sessions_mean: rows.reduce((sum, row) => sum + row.injected_ids.length, 0) / Math.max(1, rows.length),
    empty_context_count: rows.filter((row) => row.injected_ids.length === 0).length,
  };
  writeJson(join(options.workDir, 'retrieval-summary.json'), summary);
  log(`retrieval done: ${rows.length} questions, recall@10 ${metrics.recall_at_10.toFixed(3)}, injected recall ${injectedRecall.toFixed(3)}, empty context ${summary.empty_context_count}`);
}

async function callClaude(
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

async function forEachPending<T extends { id: string }>(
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

// 문서 id 앞부분은 _abs 를 뗀 id 라 X 와 X_abs 가 겹친다(haystack 은 서로 다르다). 날짜는 전체 question_id 로 찾는다.
function loadSessionDates(datasetPath: string): Map<string, string[]> {
  const records = JSON.parse(readFileSync(datasetPath, 'utf8')) as Array<SessionTurnSource & { question_id: string }>;
  return new Map(records.map((record) => [record.question_id, record.haystack_dates]));
}

async function answer(options: Options, dataset: AgentMemoryBenchmarkDataset): Promise<void> {
  const retrieval = new Map(
    readJsonl<RetrievalRow>(join(options.workDir, 'retrieval.jsonl')).map((row) => [row.question_id, row]),
  );
  const contentById = new Map(dataset.documents.map((document) => [document.id, document.content]));
  const datesByQuestion = loadSessionDates(options.datasetPath);
  const answersPath = armPath(options, 'answers', 'jsonl');
  const done = new Set(readJsonl<AnswerRow>(answersPath).map((row) => row.question_id));
  const client = new Anthropic({ maxRetries: 0 });
  const failures = await forEachPending(dataset.taskCases ?? [], done, options.concurrency, async (testCase) => {
    const row = retrieval.get(testCase.id);
    if (!row) {
      throw new Error('retrieval row missing');
    }
    const sessions = contextIds(row, options.context).map((documentId) => {
      // 검색은 question_id scope 안에서만 돌아 문맥 세션은 늘 이 문항의 haystack 이다.
      const index = documentId.split(':')[1];
      const date = datesByQuestion.get(testCase.id)?.[Number(index)];
      if (!date) {
        throw new Error('session date missing');
      }
      return {
        date,
        content: contentById.get(documentId) ?? '',
      };
    });
    const result = await callClaude(
      client,
      options.model,
      buildReaderPrompt(sessions, testCase.questionDate, testCase.question),
      READER_MAX_TOKENS,
    );
    if (result.stop_reason === 'max_tokens' || result.text.trim().length === 0) {
      throw new Error('answer empty or truncated');
    }
    const out: AnswerRow = {
      question_id: testCase.id,
      hypothesis: result.text.trim(),
      model: options.model,
      stop_reason: result.stop_reason,
      usage: result.usage,
    };
    appendFileSync(answersPath, `${JSON.stringify(out)}\n`);
  });
  log(`answer done: ${readJsonl<AnswerRow>(answersPath).length} rows, ${failures} failures this run`);
}

async function judge(options: Options, dataset: AgentMemoryBenchmarkDataset): Promise<void> {
  const answers = new Map(
    readJsonl<AnswerRow>(armPath(options, 'answers', 'jsonl')).map((row) => [row.question_id, row]),
  );
  const judgePath = armPath(options, 'judge', 'jsonl');
  const done = new Set(currentJudgements(readJsonl<JudgeRow>(judgePath), answers).map((row) => row.question_id));
  const client = new Anthropic({ maxRetries: 0 });
  const cases = (dataset.taskCases ?? []).filter((testCase) => answers.has(testCase.id));
  const failures = await forEachPending(cases, done, options.concurrency, async (testCase) => {
    const hypothesis = answers.get(testCase.id)!.hypothesis;
    const result = await callClaude(
      client,
      options.model,
      buildJudgePrompt(
        testCase.questionType as QuestionType,
        testCase.question,
        testCase.expectedAnswer,
        hypothesis,
        testCase.abstention,
      ),
      JUDGE_MAX_TOKENS,
    );
    if (result.stop_reason === 'max_tokens' || result.text.trim().length === 0) {
      throw new Error('judge output empty or truncated');
    }
    const parsed = parseJudgeLabel(result.text);
    const out: JudgeRow = {
      question_id: testCase.id,
      question_type: testCase.questionType as QuestionType,
      abstention: testCase.abstention,
      label: parsed.label,
      single_word: parsed.single_word,
      hypothesis_sha256: sha256(hypothesis),
      model: options.model,
      usage: result.usage,
    };
    appendFileSync(judgePath, `${JSON.stringify(out)}\n`);
  });
  log(`judge done: ${readJsonl<JudgeRow>(judgePath).length} rows, ${failures} failures this run`);
}

function report(options: Options, dataset: AgentMemoryBenchmarkDataset): void {
  const taskCases = new Map((dataset.taskCases ?? []).map((testCase) => [testCase.id, testCase]));
  const retrieval = new Map(
    readJsonl<RetrievalRow>(join(options.workDir, 'retrieval.jsonl')).map((row) => [row.question_id, row]),
  );
  // 문항마다 마지막 답만 쓴다. 다시 만든 답이 옛 답과 함께 남아도 건수와 비용을 두 번 세지 않는다.
  const answersById = new Map(
    readJsonl<AnswerRow>(armPath(options, 'answers', 'jsonl')).map((row) => [row.question_id, row]),
  );
  const answers = [...answersById.values()];
  const judgements = currentJudgements(readJsonl<JudgeRow>(armPath(options, 'judge', 'jsonl')), answersById);
  const stale = judgements.filter((row) => !taskCases.has(row.question_id) || !retrieval.has(row.question_id));
  if (stale.length > 0) {
    throw new Error(`${stale.length} judge rows have no task case or retrieval row; the work dir mixes runs`);
  }
  // 실패한 문항을 분모에서 빼면 정답률이 부풀므로, 판정이 빠진 문항이 있으면 집계하지 않는다.
  const missing = taskCases.size - judgements.length;
  if (missing > 0) {
    throw new Error(`${missing} questions have no current judgement; rerun answer and judge first`);
  }
  const sessionOf = (documentId: string): string => documentId.split(':').slice(2).join(':');
  const judgeResults: LongMemEvalJudgeResult[] = judgements.map((row) => {
    const testCase: AgentMemoryTaskCase = taskCases.get(row.question_id)!;
    return {
      question_id: row.question_id,
      hypothesis: answersById.get(row.question_id)?.hypothesis ?? '',
      correct: row.label,
      cited_evidence_session_ids: [...new Set(contextIds(retrieval.get(row.question_id)!, options.context).map(sessionOf))],
      required_evidence_session_ids: testCase.requiredEvidenceSessionIds,
      judge: { provider: 'anthropic', model: row.model, prompt_version: 'longmemeval-v1' },
    };
  });
  writeFileSync(
    armPath(options, 'judge-results', 'jsonl'),
    judgeResults.map((row) => JSON.stringify(row)).join('\n') + '\n',
  );
  const answerUsage = sumUsage(answers);
  const judgeUsage = sumUsage(judgements);
  const model = answers[0]?.model ?? options.model;
  const judgeModel = judgements[0]?.model ?? options.model;
  const result = {
    git_sha: gitSha(),
    context: options.context,
    reader_model: model,
    judge_model: judgeModel,
    answer_count: answers.length,
    answer_stop_reasons: answers.reduce<Record<string, number>>((counts, row) => {
      const key = row.stop_reason ?? 'null';
      counts[key] = (counts[key] ?? 0) + 1;
      return counts;
    }, {}),
    empty_hypothesis_count: answers.filter((row) => row.hypothesis.length === 0).length,
    ...summarizeJudgements(judgements),
    // 근거 세션이 있는 문항만(abstention 제외), retrieve 의 recall 과 같은 기준.
    evidence_coverage: aggregateJudgeResults(
      judgeResults.filter((row) => !taskCases.get(row.question_id)!.abstention),
    ).evidence_coverage,
    usage_basis: 'latest row per question (discarded calls are not counted)',
    usage: {
      answer: { ...answerUsage, cost_usd: costUsd(model, answerUsage) },
      judge: { ...judgeUsage, cost_usd: costUsd(judgeModel, judgeUsage) },
    },
  };
  writeJson(armPath(options, 'qa-report', 'json'), result);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

async function main(): Promise<void> {
  const options = parseOptions(parseCliArgs().args);
  mkdirSync(options.workDir, { recursive: true });
  const dataset = adaptLongMemEvalS(options.datasetPath, { sourceRevision: options.datasetRevision });
  if (options.stage === 'retrieve') {
    await retrieve(options, dataset);
  } else if (options.stage === 'answer') {
    await answer(options, dataset);
  } else if (options.stage === 'judge') {
    await judge(options, dataset);
  } else {
    report(options, dataset);
  }
}

if (isMain(import.meta.url)) {
  main()
    .then(() => process.exit(0))
    .catch((error) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    });
}
