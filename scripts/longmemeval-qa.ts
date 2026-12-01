#!/usr/bin/env node
/**
 * LongMemEval-S 정답률 측정 (#1857).
 * retrieve: 운영 검색 경로(hybridSearchEngine.search)로 500문항(abstention 포함)의 상위 10개와 토큰 예산 안 주입분을 남긴다.
 * answer: 주입분을 공식 reader 프롬프트(flat-session, CoT)에 넣어 답을 만든다.
 * judge: 공식 evaluate_qa.py 의 유형별 판정 프롬프트로 판정하고 기존 판정 JSONL 형식으로 낸다.
 * report: 공식 print_qa_metrics.py 의 지표(유형별, 전체, 유형 평균, abstention)와 토큰, 비용을 낸다.
 * 문항, 대화, 답 원문은 --work-dir 파일에만 쓰고 stdout 에는 건수와 비율만 낸다.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isMain, parseArgs as parseCliArgs } from './lib/cli.js';
import { DEFAULT_MAX_INPUT_TOKENS, runBatches } from './lib/longmemeval-qa-claude.js';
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
  asQuestionType,
  buildJudgePrompt,
  buildReaderPrompt,
  buildSessionDateLookup,
  contextSha256,
  currentJudgements,
  parseJudgeLabel,
  rowsCostUsd,
  sha256,
  summarizeJudgements,
  sumUsage,
  type CallUsage,
  type JudgeRow,
  type QuestionType,
  type SessionDateSource,
} from './lib/longmemeval-qa-protocol.js';

const DEFAULT_MODEL = 'claude-haiku-5-5';
const READER_MAX_TOKENS = 8_000;
const JUDGE_MAX_TOKENS = 2_000;
const KNOWN_FLAGS = new Set([
  '--dataset',
  '--work-dir',
  '--model',
  '--max-input-tokens',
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
  /** 답을 만든 문맥(문서 id 목록)의 sha256. */
  context_sha256: string;
  usage: CallUsage;
  /** Message Batches 로 받은 행. 없으면 #1895 전 실시간 호출 행이다. */
  pricing?: 'batch';
}

interface Options {
  stage: 'retrieve' | 'answer' | 'judge' | 'report';
  datasetPath: string;
  workDir: string;
  model: string;
  maxInputTokens: number;
  embedding: string;
  datasetRevision?: string;
  context: ContextArm;
}

/**
 * budget: 상위 10개 중 토큰 예산 안 주입분(벤치마크 주입 지표와 같은 자르기).
 * top10: 검색 상위 10개 세션 전체. 10 은 검색 top_k 와 맞춘 우리 값이다(공식 run_generation.py 의 TOPK 는 실행 인자).
 */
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
    maxInputTokens: parsePositiveInteger('--max-input-tokens', values.get('--max-input-tokens') ?? String(DEFAULT_MAX_INPUT_TOKENS)),
    embedding: values.get('--embedding') ?? 'minilm',
    datasetRevision: values.get('--dataset-revision'),
    context: parseContextArm(values.get('--context') ?? 'budget'),
  };
}

function parsePositiveInteger(flag: string, value: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${flag} must be a positive integer`);
  }
  return parsed;
}

function parseContextArm(value: string): ContextArm {
  if (!(CONTEXT_ARMS as readonly string[]).includes(value)) {
    throw new Error(`--context must be one of ${CONTEXT_ARMS.join(', ')}`);
  }
  return value as ContextArm;
}

/** repair 는 그 파일에 append 하는 단계만 켠다. 다른 단계가 쓰는 도중의 파일을 고쳐 쓰지 않는다. */
function readJsonl<T>(path: string, repair = false): T[] {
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
      if (repair) {
        writeFileSync(path, lines.slice(0, -1).map((kept) => `${kept}\n`).join(''));
      }
      log(`${repair ? 'removed' : 'skipped'} truncated last line of ${path}`);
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

function readRetrieval(options: Options): Map<string, RetrievalRow> {
  const path = join(options.workDir, 'retrieval.jsonl');
  if (!existsSync(path)) {
    throw new Error(`${path} is missing; run retrieve first`);
  }
  return new Map(readJsonl<RetrievalRow>(path).map((row) => [row.question_id, row]));
}

/**
 * 지금 검색 결과로 만든 답만, 문항마다 마지막 것. 작업 폴더에 다른 실행(검색, 데이터셋)의 답이 남아도
 * 문맥 hash 가 다르거나 task case 가 아니면 쓰지 않는다.
 */
function currentAnswers(
  rows: AnswerRow[],
  retrieval: Map<string, RetrievalRow>,
  options: Options,
  taskIds: Set<string>,
): Map<string, AnswerRow> {
  const latest = new Map<string, AnswerRow>();
  for (const row of rows) {
    const context = retrieval.get(row.question_id);
    if (taskIds.has(row.question_id) && context && row.context_sha256 === contextSha256(contextIds(context, options.context))) {
      latest.set(row.question_id, row);
    }
  }
  return latest;
}

/** 한 보고서에는 한 모델의 행만 넣는다. 섞이면 모델 이름과 단가가 틀린다. */
function singleModel(rows: Array<{ model: string }>, fallback: string, what: string): string {
  const models = new Set(rows.map((row) => row.model));
  if (models.size > 1) {
    throw new Error(`${what} rows mix models: ${[...models].join(', ')}`);
  }
  return rows[0]?.model ?? fallback;
}

function failIfAny(failures: number, stage: string): void {
  log(`${stage} done: ${failures} failures this run`);
  if (failures > 0) {
    throw new Error(`${stage}: ${failures} items failed; rerun to retry them`);
  }
}

async function answer(options: Options, dataset: AgentMemoryBenchmarkDataset): Promise<void> {
  const retrieval = readRetrieval(options);
  const taskCases = dataset.taskCases ?? [];
  const contentById = new Map(dataset.documents.map((document) => [document.id, document.content]));
  const sessionDate = buildSessionDateLookup(
    JSON.parse(readFileSync(options.datasetPath, 'utf8')) as SessionDateSource[],
  );
  const answersPath = armPath(options, 'answers', 'jsonl');
  const existing = currentAnswers(
    readJsonl<AnswerRow>(answersPath, true),
    retrieval,
    options,
    new Set(taskCases.map((testCase) => testCase.id)),
  );
  const done = new Set([...existing.values()].filter((row) => row.model === options.model).map((row) => row.question_id));
  const requests = taskCases.filter((testCase) => !done.has(testCase.id)).map((testCase) => {
    const row = retrieval.get(testCase.id);
    if (!row) {
      throw new Error(`${testCase.id}: retrieval row missing`);
    }
    const ids = contextIds(row, options.context);
    const sessions = ids.map((documentId) => {
      const content = contentById.get(documentId);
      if (content === undefined) {
        throw new Error(`${testCase.id}: context document missing from dataset`);
      }
      // 검색은 question_id scope 안에서만 돌아 문맥 세션은 늘 이 문항의 haystack 이다.
      return { date: sessionDate(testCase.id, documentId), content };
    });
    return {
      questionId: testCase.id,
      prompt: buildReaderPrompt(sessions, testCase.questionDate, testCase.question),
      maxTokens: READER_MAX_TOKENS,
      meta: { context_sha256: contextSha256(ids) },
    };
  });
  const failures = await runBatches({
    model: options.model,
    requests,
    statePath: armPath(options, 'answer-batches', 'json'),
    maxInputTokens: options.maxInputTokens,
    log: (message) => log(`answer: ${message}`),
    onResult: (result) => {
      const out: AnswerRow = {
        question_id: result.questionId,
        hypothesis: result.text.trim(),
        model: options.model,
        stop_reason: result.stop_reason,
        context_sha256: result.meta.context_sha256,
        usage: result.usage,
        pricing: 'batch',
      };
      appendFileSync(answersPath, `${JSON.stringify(out)}\n`);
    },
  });
  failIfAny(failures, 'answer');
}

async function judge(options: Options, dataset: AgentMemoryBenchmarkDataset): Promise<void> {
  const taskCases = dataset.taskCases ?? [];
  const answers = currentAnswers(
    readJsonl<AnswerRow>(armPath(options, 'answers', 'jsonl')),
    readRetrieval(options),
    options,
    new Set(taskCases.map((testCase) => testCase.id)),
  );
  const judgePath = armPath(options, 'judge', 'jsonl');
  const done = new Set(
    currentJudgements(readJsonl<JudgeRow>(judgePath, true), answers)
      .filter((row) => row.model === options.model)
      .map((row) => row.question_id),
  );
  const requests = taskCases
    .filter((testCase) => answers.has(testCase.id) && !done.has(testCase.id))
    .map((testCase) => {
      const hypothesis = answers.get(testCase.id)!.hypothesis;
      const questionType = asQuestionType(testCase.questionType);
      return {
        questionId: testCase.id,
        prompt: buildJudgePrompt(questionType, testCase.question, testCase.expectedAnswer, hypothesis, testCase.abstention),
        maxTokens: JUDGE_MAX_TOKENS,
        // 보낸 때 답의 hash. 그 사이 답이 바뀌면 이 판정은 currentJudgements 에서 빠진다.
        meta: { hypothesis_sha256: sha256(hypothesis), question_type: questionType, abstention: testCase.abstention },
      };
    });
  const failures = await runBatches({
    model: options.model,
    requests,
    statePath: armPath(options, 'judge-batches', 'json'),
    maxInputTokens: options.maxInputTokens,
    log: (message) => log(`judge: ${message}`),
    onResult: (result) => {
      const parsed = parseJudgeLabel(result.text);
      const out: JudgeRow = {
        question_id: result.questionId,
        question_type: result.meta.question_type,
        abstention: result.meta.abstention,
        label: parsed.label,
        single_word: parsed.single_word,
        hypothesis_sha256: result.meta.hypothesis_sha256,
        model: options.model,
        usage: result.usage,
        pricing: 'batch',
      };
      appendFileSync(judgePath, `${JSON.stringify(out)}\n`);
    },
  });
  failIfAny(failures, 'judge');
}

function report(options: Options, dataset: AgentMemoryBenchmarkDataset): void {
  const taskCases = new Map((dataset.taskCases ?? []).map((testCase) => [testCase.id, testCase]));
  const retrieval = readRetrieval(options);
  // 지금 검색과 task case 에 맞는 답만, 문항마다 마지막 것. 옛 답이 남아도 건수와 비용을 두 번 세지 않는다.
  const answersById = currentAnswers(
    readJsonl<AnswerRow>(armPath(options, 'answers', 'jsonl')),
    retrieval,
    options,
    new Set(taskCases.keys()),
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
  const model = singleModel(answers, options.model, 'answer');
  const judgeModel = singleModel(judgements, options.model, 'judge');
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
      answer: { ...answerUsage, cost_usd: rowsCostUsd(model, answers) },
      judge: { ...judgeUsage, cost_usd: rowsCostUsd(judgeModel, judgements) },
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
