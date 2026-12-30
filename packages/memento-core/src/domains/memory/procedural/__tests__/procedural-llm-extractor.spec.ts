/**
 * LlmProceduralExtractor 단위 테스트
 * Given/When/Then 및 주입된 completion으로 실제 LLM 호출 없이 검증
 */

import { describe, it, expect, vi } from 'vitest';
import { LlmProceduralExtractor } from '../procedural-llm-extractor.js';
import type { FailureEvent } from '../../../../shared/types/failure-event.js';
import type { ExtractedProceduralMemory } from '../procedural-memory-extractor.types.js';

describe('LlmProceduralExtractor', () => {
  it('Given: 유효한 JSON 응답을 반환하는 completion이 주어졌을 때, When: extract()를 호출하면, Then: ExtractedProceduralMemory를 반환한다', async () => {
    const validPayload: ExtractedProceduralMemory = {
      workflow_name: '데이터 검증',
      skill_name: '검증 스킬',
      steps: '["단계1", "단계2"]',
      trigger_conditions: '{"tool_name":"remember"}',
      task_goal: '테스트 작업'
    };
    const completion = vi.fn().mockResolvedValue(JSON.stringify(validPayload));

    const extractor = new LlmProceduralExtractor({ completion });
    const notes = { original_task: '테스트', suggested_improvements: '검증하라' };
    const result = await extractor.extract(notes);

    expect(result).not.toBeNull();
    expect(result?.workflow_name).toBe('데이터 검증');
    expect(result?.skill_name).toBe('검증 스킬');
    expect(result?.steps).toBe('["단계1", "단계2"]');
    expect(completion).toHaveBeenCalledTimes(1);
  });

  it('Given: completion이 잘못된 JSON을 반환했을 때, When: extract()를 호출하면, Then: null을 반환한다', async () => {
    const completion = vi.fn().mockResolvedValue('not valid json {');

    const extractor = new LlmProceduralExtractor({ completion });
    const result = await extractor.extract({ original_task: 'x' });

    expect(result).toBeNull();
  });

  it('Given: completion이 예외를 던졌을 때, When: extract()를 호출하면, Then: null을 반환한다', async () => {
    const completion = vi.fn().mockRejectedValue(new Error('Network error'));

    const extractor = new LlmProceduralExtractor({ completion });
    const result = await extractor.extract({ original_task: 'x' });

    expect(result).toBeNull();
  });

  it('Given: completion이 코드블록으로 감싼 JSON을 반환했을 때, When: extract()를 호출하면, Then: 파싱된 객체를 반환한다', async () => {
    const validPayload = {
      workflow_name: '마이그레이션',
      skill_name: '스키마 변경',
      steps: '[]',
      trigger_conditions: '{}',
      task_goal: '목표'
    };
    const completion = vi.fn().mockResolvedValue('```json\n' + JSON.stringify(validPayload) + '\n```');

    const extractor = new LlmProceduralExtractor({ completion });
    const result = await extractor.extract({});

    expect(result).not.toBeNull();
    expect(result?.workflow_name).toBe('마이그레이션');
  });
});

describe('LlmProceduralExtractor 가 보내는 글', () => {
  const VALUE = 'Kx7mQ2vLp9RtW4';
  const sentFor = async (notes: Record<string, unknown>, event?: FailureEvent) => {
    const completion = vi.fn().mockResolvedValue('{}');
    await new LlmProceduralExtractor({ completion }).extract(notes, event);
    const [messages] = completion.mock.calls[0] as [Array<{ role: string; content: string }>];
    return messages[1]!.content;
  };

  it('글 속의 비밀 값과 이름이 붙은 칸의 값을 표식으로 바꾼다', async () => {
    const notes = {
      original_task: `배포할 때 DB_PASSWORD=${VALUE} 를 썼다`,
      attempts: [{ api_key: VALUE, result: '실패' }],
    };
    const event = { tool_name: 'bash', error_type: 'exit', original_task: `export DB_PASSWORD=${VALUE}` } as unknown as FailureEvent;
    const sent = await sentFor(notes, event);
    expect(sent).not.toContain(VALUE);
    expect(JSON.parse(sent)).toMatchObject({
      reflection_notes: { original_task: '배포할 때 DB_PASSWORD=[REDACTED:PASSWORD] 를 썼다', attempts: [{ result: '실패' }] },
      event: { tool_name: 'bash', error_type: 'exit', original_task: 'export DB_PASSWORD=[REDACTED:PASSWORD]' },
    });
    expect(notes.attempts[0]!.api_key).toBe(VALUE);
  });

  it('비밀 값이 없는 기록은 칸의 순서까지 그대로 보낸다', async () => {
    const notes = {
      z_last: '먼저 적은 칸', original_task: '비밀번호를 석 달마다 바꾸는 일  🏠\n', count: 3, ok: false, none: null, skipped: undefined,
      at: new Date('2026-12-01T00:00:00.000Z'), steps: ['npm run build', { b: 1, a: 2 }],
    };
    expect(await sentFor(notes)).toBe(JSON.stringify({ reflection_notes: notes }, null, 2));
  });

  it('가린 값을 표식째 옮겨 적은 응답은 쓰지 않아 규칙 추출로 넘어간다', async () => {
    const reply = (steps: string) => vi.fn().mockResolvedValue(JSON.stringify({ workflow_name: '배포', skill_name: null, steps, trigger_conditions: null, task_goal: null }));
    const extract = (steps: string, task: string) => new LlmProceduralExtractor({ completion: reply(steps) }).extract({ original_task: task });
    const masked = `DB_PASSWORD=${VALUE} 로 배포`;
    expect(await extract('DB_PASSWORD=[REDACTED:PASSWORD] 를 넣는다', masked)).toBeNull();
    expect(await extract('환경 변수를 넣는다', masked)).toMatchObject({ steps: '환경 변수를 넣는다' });
    expect(await extract('로그의 [REDACTED:PASSWORD] 를 찾는다', '로그의 [REDACTED:PASSWORD] 찾기')).toMatchObject({ steps: '로그의 [REDACTED:PASSWORD] 를 찾는다' });
  });

  it('자모로 나뉜 글은 맞춘 뒤에 가리고, 보내는 글에만 쓰는 모양도 표식으로 바꾼다', async () => {
    const sent = await sentFor({ original_task: `비밀번호는 ${VALUE} 이다`.normalize('NFD'), files: [{ 'Call_01024681357_2026': '02-246-1357' }] });
    expect(JSON.parse(sent)).toEqual({
      reflection_notes: { original_task: '비밀번호는 [REDACTED:PASSWORD] 이다', files: [{ 'Call_[REDACTED:PHONE]_2026': '[REDACTED:PHONE]' }] },
    });
  });

  it('글자 형태만 맞춘 기록은 가린 기록으로 보지 않는다', async () => {
    const steps = '로그의 [REDACTED:PASSWORD] 를 찾는다';
    const completion = vi.fn().mockResolvedValue(JSON.stringify({ workflow_name: '배포', skill_name: null, steps, trigger_conditions: null, task_goal: null }));
    expect(await new LlmProceduralExtractor({ completion }).extract({ original_task: '로그 찾기'.normalize('NFD') })).toMatchObject({ steps });
  });
});
