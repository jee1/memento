import { describe, expect, it } from 'vitest';
import {
  buildJudgePrompt,
  buildReaderPrompt,
  costUsd,
  parseJudgeLabel,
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
});
