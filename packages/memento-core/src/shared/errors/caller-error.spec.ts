import { describe, expect, it, vi } from 'vitest';
import { RecallTool } from '../../domains/memory/recall/recall-tool.js';
import { ForgetTool } from '../../domains/memory/tools/forget-tool.js';
import { GetRelationsTool } from '../../domains/relation/tools/get-relations-tool.js';
import { logger } from '../utils/logger.js';
import { clientSafeReason } from './caller-error.js';
import { ToolInputValidationError } from './tool-input-validation-error.js';

/** 어느 속성을 따라가도 호출하면 실패하는 DB 대역 */
const failingDb: any = new Proxy(function stub() {}, {
  get: (_target, key) => (key === 'then' || typeof key === 'symbol' ? undefined : failingDb),
  apply: () => {
    throw new Error('stub dependency failure');
  },
});

const payload = (result: { content: Array<{ text?: string }> }) => JSON.parse(result.content[0]!.text!);

describe('도구 결과에 싣는 사유', () => {
  it('호출자 오류는 문구를 그대로 쓰고, 그 밖은 정해진 문구를 쓰고 로그에 남긴다', () => {
    const logged = vi.spyOn(logger, 'error').mockImplementation(() => {});
    try {
      expect(clientSafeReason(new ToolInputValidationError('fix this'), 'x')).toBe('fix this');
      expect(logged).not.toHaveBeenCalled();
      expect(clientSafeReason(new Error('stub dependency failure'), 'x')).toBe('Internal Server Error');
      expect(JSON.stringify(logged.mock.calls)).toContain('stub dependency failure');
    } finally {
      logged.mockRestore();
    }
  });

  it.each(['DuplicateRelationError', 'CyclicRelationError'])('%s 는 name 만 같아도 안내 문구를 남긴다', (name) => {
    const error = Object.assign(new Error('관계 안내'), { name });

    expect(clientSafeReason(error, 'x')).toBe('관계 안내');
  });

  it('배치 결과와 관계 도구 결과도 같은 규칙을 따른다', async () => {
    const context = { db: failingDb, services: {} } as never;

    const batch = payload(await new ForgetTool().handle({ batch: ['mem_a'] }, context));
    const relations = payload(await new GetRelationsTool().handle({ memory_id: 'mem_a' }, context));

    expect(batch.batch_result.failed).toEqual([{ id: 'mem_a', error: 'Internal Server Error' }]);
    expect(relations).toMatchObject({ success: false, error: 'QUERY_FAILED', message: 'Internal Server Error' });
  });

  it('recall 은 호출자 오류를 문구의 낱말과 상관없이 타입 그대로 던진다', async () => {
    const context = { db: {} as never, services: {} as never, boundAgentId: 'agent-1' };

    await expect(
      new RecallTool().handle({ query: 'x', type: 'semantic', agent_id: 'search' } as never, context as never),
    ).rejects.toBeInstanceOf(ToolInputValidationError);
  });
});
