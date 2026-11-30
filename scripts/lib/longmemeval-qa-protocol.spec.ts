import { describe, expect, it } from 'vitest';
import {
  asQuestionType,
  buildJudgePrompt,
  buildReaderPrompt,
  buildSessionDateLookup,
  costUsd,
  currentJudgements,
  parseJudgeLabel,
  rowsCostUsd,
  sha256,
  summarizeJudgements,
  type JudgeRow,
  type QuestionType,
} from './longmemeval-qa-protocol.js';

function row(question_type: QuestionType, label: boolean, abstention = false): JudgeRow {
  return {
    question_id: `${question_type}-${label}-${abstention}`,
    question_type,
    abstention,
    label,
    single_word: true,
    hypothesis_sha256: '',
    model: 'claude-haiku-5-5',
    usage: { input_tokens: 0, output_tokens: 0 },
  };
}

describe('LongMemEval QA protocol', () => {
  it('routes abstention questions to the unanswerable template whatever their type', () => {
    const prompt = buildJudgePrompt('temporal-reasoning', 'Q?', 'not mentioned', 'I do not know', true);
    expect(prompt).toContain('unanswerable question');
    expect(prompt).not.toContain('off-by-one');
  });

  it('uses the type-specific official templates', () => {
    expect(buildJudgePrompt('temporal-reasoning', 'Q?', '18 days', '19 days', false)).toContain('off-by-one');
    expect(buildJudgePrompt('knowledge-update', 'Q?', 'B', 'A then B', false)).toContain('updated answer');
    expect(buildJudgePrompt('single-session-preference', 'Q?', 'likes tea', 'tea', false)).toContain('Rubric: likes tea');
    expect(buildJudgePrompt('multi-session', 'Q?', '3', '3', false)).toContain('Correct Answer: 3');
  });

  it('reads labels with the official substring rule and flags non single-word output', () => {
    expect(parseJudgeLabel(' Yes. ')).toEqual({ label: true, single_word: true });
    expect(parseJudgeLabel('no')).toEqual({ label: false, single_word: true });
    expect(parseJudgeLabel('No, although yes in part')).toEqual({ label: true, single_word: false });
  });

  it('orders sessions by date and puts the question date before the question', () => {
    const prompt = buildReaderPrompt(
      [
        { date: '2023/05/21 (Sun) 10:00', content: 'later session' },
        { date: '2023/05/20 (Sat) 09:00', content: 'earlier session' },
      ],
      '2023/06/01 (Thu) 12:00',
      'What happened?',
    );
    expect(prompt.indexOf('earlier session')).toBeLessThan(prompt.indexOf('later session'));
    expect(prompt).toMatch(/### Session 1:\nSession Date: 2023\/05\/20/);
    expect(prompt.endsWith('Current Date: 2023/06/01 (Thu) 12:00\nQuestion: What happened?\nAnswer (step by step):')).toBe(true);
  });

  it('reports overall, task-averaged (present types only) and abstention accuracy separately', () => {
    const summary = summarizeJudgements([
      row('multi-session', true),
      row('multi-session', true),
      row('multi-session', false),
      row('temporal-reasoning', false, true),
    ]);
    expect(summary.overall_accuracy).toBe(0.5);
    expect(summary.by_type['multi-session']).toEqual({ accuracy: 2 / 3, count: 3 });
    expect(summary.task_averaged_accuracy).toBeCloseTo((2 / 3 + 0) / 2);
    expect(summary.abstention_accuracy).toBe(0);
    expect(summary.abstention_count).toBe(1);
  });

  it('prices Haiku 5.5 usage per million tokens', () => {
    expect(costUsd('claude-haiku-5-5', { input_tokens: 1_000_000, output_tokens: 1_000_000 })).toBeCloseTo(0.6);
    expect(costUsd('unknown-model', { input_tokens: 1, output_tokens: 1 })).toBeNull();
  });

  it('prices Message Batches rows at half and older realtime rows at full price', () => {
    const usage = { input_tokens: 1_000_000, output_tokens: 1_000_000 };
    expect(rowsCostUsd('claude-haiku-5-5', [{ usage, pricing: 'batch' }, { usage }])).toBeCloseTo(0.9);
    expect(rowsCostUsd('unknown-model', [{ usage }])).toBeNull();
  });

  it('finds session dates by the full question id, so X and X_abs do not share dates', () => {
    // X 와 X_abs 는 문서 id 앞부분(_abs 를 뗀 id)이 같고 haystack 날짜가 다르다. 데이터셋에서 X_abs 가 뒤에 온다.
    const sessionDate = buildSessionDateLookup([
      { question_id: 'q1', haystack_dates: ['2023/01/01 (Sun) 10:00', '2023/01/02 (Mon) 10:00'] },
      { question_id: 'q1_abs', haystack_dates: ['2024/05/05 (Sun) 10:00', '2024/05/06 (Mon) 10:00'] },
    ]);
    expect(sessionDate('q1', 'q1:001:s-a2')).toBe('2023/01/02 (Mon) 10:00');
    expect(sessionDate('q1_abs', 'q1:000:s-b1')).toBe('2024/05/05 (Sun) 10:00');
    expect(() => sessionDate('q1', 'q1:009:s-a9')).toThrow('session date missing');
  });

  it('keeps only judgements whose hypothesis hash matches the current answer, latest first', () => {
    const judged = (label: boolean, hypothesis: string): JudgeRow => ({
      ...row('multi-session', label),
      question_id: 'q1',
      hypothesis_sha256: sha256(hypothesis),
    });
    const rows = [judged(false, 'old answer'), judged(true, 'new answer'), judged(false, 'new answer')];
    expect(currentJudgements(rows, new Map([['q1', { hypothesis: 'new answer' }]]))).toEqual([rows[2]]);
    expect(currentJudgements(rows, new Map([['q1', { hypothesis: 'other answer' }]]))).toEqual([]);
    expect(currentJudgements(rows, new Map())).toEqual([]);
  });

  it('rejects a question type the official judge has no template for', () => {
    expect(asQuestionType('multi-session')).toBe('multi-session');
    expect(() => asQuestionType('renamed-type')).toThrow('Unknown question type renamed-type');
  });
});
