/**
 * LongMemEval 공식 QA 절차(#1857). 프롬프트는 xiaowu0162/LongMemEval 9e0b455f 의
 * src/generation/run_generation.py 와 src/evaluation/evaluate_qa.py, 지표는 print_qa_metrics.py 를 옮겼다.
 */
import { createHash } from 'node:crypto';

export const QUESTION_TYPES = [
  'single-session-user',
  'single-session-preference',
  'single-session-assistant',
  'multi-session',
  'temporal-reasoning',
  'knowledge-update',
] as const;
export type QuestionType = (typeof QUESTION_TYPES)[number];

/** 2026-11 Anthropic 공개 단가(100K 토큰 이하 프롬프트), 백만 토큰당 달러. */
const PRICE_PER_MTOK: Record<string, { input: number; output: number }> = {
  'claude-haiku-5-5': { input: 0.1, output: 0.5 },
};

export interface CallUsage {
  input_tokens: number;
  output_tokens: number;
}

export interface JudgeRow {
  question_id: string;
  question_type: QuestionType;
  abstention: boolean;
  label: boolean;
  /** 판정 출력이 yes/no 한 낱말이었는가. 아니면 공식 규칙('yes' 포함)으로 읽은 값이다. */
  single_word: boolean;
  /** 판정한 답(hypothesis)의 sha256. 답을 다시 만들면 옛 판정을 쓰지 않는다. */
  hypothesis_sha256: string;
  model: string;
  usage: CallUsage;
  /** Message Batches 로 받은 행. 없으면 #1895 전 실시간 호출 행이다. */
  pricing?: 'batch';
}

/** 공식 run_generation.py, flat-session + CoT, merge_key_expansion_into_value none. */
export function buildReaderPrompt(
  sessions: Array<{ date: string; content: string }>,
  questionDate: string,
  question: string,
): string {
  const ordered = [...sessions].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const history = ordered
    .map((session, index) => `\n### Session ${index + 1}:\nSession Date: ${session.date}\nSession Content:\n\n${session.content}\n`)
    .join('');
  return `I will give you several history chats between you and a user. Please answer the question based on the relevant chat history. Answer the question step by step: first extract all the relevant information, and then reason over the information to get the answer.\n\n\nHistory Chats:\n\n${history}\n\nCurrent Date: ${questionDate}\nQuestion: ${question}\nAnswer (step by step):`;
}

/** 공식 evaluate_qa.py 의 get_anscheck_prompt 를 그대로 옮겼다. */
export function buildJudgePrompt(
  task: QuestionType,
  question: string,
  answer: string,
  response: string,
  abstention: boolean,
): string {
  if (abstention) {
    return `I will give you an unanswerable question, an explanation, and a response from a model. Please answer yes if the model correctly identifies the question as unanswerable. The model could say that the information is incomplete, or some other information is given but the asked information is not.\n\nQuestion: ${question}\n\nExplanation: ${answer}\n\nModel Response: ${response}\n\nDoes the model correctly identify the question as unanswerable? Answer yes or no only.`;
  }
  switch (task) {
    case 'single-session-user':
    case 'single-session-assistant':
    case 'multi-session':
      return `I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no. \n\nQuestion: ${question}\n\nCorrect Answer: ${answer}\n\nModel Response: ${response}\n\nIs the model response correct? Answer yes or no only.`;
    case 'temporal-reasoning':
      return `I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no. In addition, do not penalize off-by-one errors for the number of days. If the question asks for the number of days/weeks/months, etc., and the model makes off-by-one errors (e.g., predicting 19 days when the answer is 18), the model's response is still correct. \n\nQuestion: ${question}\n\nCorrect Answer: ${answer}\n\nModel Response: ${response}\n\nIs the model response correct? Answer yes or no only.`;
    case 'knowledge-update':
      return `I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response contains some previous information along with an updated answer, the response should be considered as correct as long as the updated answer is the required answer.\n\nQuestion: ${question}\n\nCorrect Answer: ${answer}\n\nModel Response: ${response}\n\nIs the model response correct? Answer yes or no only.`;
    case 'single-session-preference':
      return `I will give you a question, a rubric for desired personalized response, and a response from a model. Please answer yes if the response satisfies the desired response. Otherwise, answer no. The model does not need to reflect all the points in the rubric. The response is correct as long as it recalls and utilizes the user's personal information correctly.\n\nQuestion: ${question}\n\nRubric: ${answer}\n\nModel Response: ${response}\n\nIs the model response correct? Answer yes or no only.`;
  }
}

/** 공식 규칙: 소문자로 바꾼 출력에 'yes' 가 있으면 정답. single_word 는 그 규칙이 모호했는지 세려고 둔다. */
export function parseJudgeLabel(output: string): { label: boolean; single_word: boolean } {
  const normalized = output.trim().toLowerCase();
  return {
    label: normalized.includes('yes'),
    single_word: /^(yes|no)[.!]?$/.test(normalized),
  };
}

export function summarizeJudgements(rows: JudgeRow[]): {
  overall_accuracy: number;
  task_averaged_accuracy: number;
  abstention_accuracy: number;
  abstention_count: number;
  by_type: Record<QuestionType, { accuracy: number; count: number }>;
  question_count: number;
  non_single_word_count: number;
} {
  const mean = (values: boolean[]): number =>
    values.length === 0 ? 0 : values.filter(Boolean).length / values.length;
  const byType = Object.fromEntries(
    QUESTION_TYPES.map((type) => {
      const labels = rows.filter((row) => row.question_type === type).map((row) => row.label);
      return [type, { accuracy: mean(labels), count: labels.length }];
    }),
  ) as Record<QuestionType, { accuracy: number; count: number }>;
  const abstention = rows.filter((row) => row.abstention).map((row) => row.label);
  // 공식 print_qa_metrics.py 는 6개 유형을 모두 평균해 빈 유형이 있으면 nan 이 된다.
  // 여기서는 빈 유형을 빼고 평균한다. 6개 유형이 모두 있으면 공식 값과 같다.
  const present = QUESTION_TYPES.filter((type) => byType[type].count > 0);
  return {
    overall_accuracy: mean(rows.map((row) => row.label)),
    task_averaged_accuracy:
      present.reduce((sum, type) => sum + byType[type].accuracy, 0) / Math.max(1, present.length),
    abstention_accuracy: mean(abstention),
    abstention_count: abstention.length,
    by_type: byType,
    question_count: rows.length,
    non_single_word_count: rows.filter((row) => !row.single_word).length,
  };
}

/** 단가를 모르는 모델은 null. 집계를 막지 않는다. */
export function costUsd(model: string, usage: CallUsage): number | null {
  const price = PRICE_PER_MTOK[model];
  if (!price) {
    return null;
  }
  return (usage.input_tokens * price.input + usage.output_tokens * price.output) / 1_000_000;
}

/** 행마다 단가를 고른다. Message Batches 행은 표준 단가의 50%, pricing 이 없는 옛 행은 표준 단가. */
export function rowsCostUsd(model: string, rows: Array<{ usage: CallUsage; pricing?: 'batch' }>): number | null {
  if (!PRICE_PER_MTOK[model]) {
    return null;
  }
  return rows.reduce((sum, row) => sum + costUsd(model, row.usage)! * (row.pricing === 'batch' ? 0.5 : 1), 0);
}

export function sumUsage(rows: Array<{ usage: CallUsage }>): CallUsage {
  return rows.reduce(
    (sum, row) => ({
      input_tokens: sum.input_tokens + row.usage.input_tokens,
      output_tokens: sum.output_tokens + row.usage.output_tokens,
    }),
    { input_tokens: 0, output_tokens: 0 },
  );
}

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** 지금 답과 hash 가 맞는 판정만, 문항마다 마지막 것. */
export function currentJudgements(rows: JudgeRow[], answers: Map<string, { hypothesis: string }>): JudgeRow[] {
  const latest = new Map<string, JudgeRow>();
  for (const row of rows) {
    const answerRow = answers.get(row.question_id);
    if (answerRow && row.hypothesis_sha256 === sha256(answerRow.hypothesis)) {
      latest.set(row.question_id, row);
    }
  }
  return [...latest.values()];
}

export interface SessionDateSource {
  question_id: string;
  haystack_dates: string[];
}

/**
 * 문맥 세션의 날짜를 찾는다. 문서 id 는 `<_abs 를 뗀 question_id>:<세션 순번>:<session id>` 라
 * X 와 X_abs 가 앞부분을 같이 쓰고 haystack 은 서로 다르다. 그래서 문서 id 앞부분이 아니라
 * 문맥을 고른 문항의 전체 question_id 로 날짜 목록을 찾고, 순번만 문서 id 에서 읽는다.
 */
export function buildSessionDateLookup(records: SessionDateSource[]): (questionId: string, documentId: string) => string {
  const datesByQuestion = new Map(records.map((record) => [record.question_id, record.haystack_dates]));
  return (questionId, documentId) => {
    const date = datesByQuestion.get(questionId)?.[Number(documentId.split(':')[1])];
    if (!date) {
      throw new Error('session date missing');
    }
    return date;
  };
}

export function asQuestionType(value: string): QuestionType {
  if (!(QUESTION_TYPES as readonly string[]).includes(value)) {
    throw new Error(`Unknown question type ${value}`);
  }
  return value as QuestionType;
}

/** 답이 어떤 문맥에서 나왔는지 가리키는 값. 검색을 다시 돌려 문맥이 바뀌면 옛 답을 쓰지 않는다. */
export function contextSha256(documentIds: string[]): string {
  return sha256(documentIds.join('\n'));
}
