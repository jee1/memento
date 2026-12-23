import { describe, expect, it } from 'vitest';
import type { ToolAuditContext } from '../audit-tool-dispatch.js';
import { readCallerMeta, searchCallerOf } from './search-caller.js';

const OLD_HOOK_ARGS = { query: '질문', type: 'semantic', tags: ['case'], limit: 15 };
const http = (over: Partial<ToolAuditContext> = {}): ToolAuditContext => ({ transport: 'mcp_http', ...over });
const named = (clientName: string): Partial<ToolAuditContext> => ({ usage: { connectionMethod: 'stdio', era: 'legacy', clientName, clientVersion: '1' } });

describe('searchCallerOf', () => {
  it('표시가 있으면 그대로 쓴다', () => {
    expect(searchCallerOf('recall', {}, http({ caller: 'hook' }))).toBe('hook');
    expect(searchCallerOf('recall', OLD_HOOK_ARGS, http({ caller: 'model' }))).toBe('model');
    expect(searchCallerOf('recall', {}, { transport: 'mcp_stdio', ...named('memento-assistant'), caller: 'model' })).toBe('model');
  });

  it('표시 없는 옛 지침 훅과 옛 비서를 자동 검색으로 본다', () => {
    expect(searchCallerOf('recall', OLD_HOOK_ARGS, http())).toBe('hook');
    expect(searchCallerOf('recall', {}, { transport: 'mcp_stdio', ...named('memento-assistant') })).toBe('hook');
  });

  it.each([
    ['다른 limit', { ...OLD_HOOK_ARGS, limit: 5 }, http()],
    ['다른 태그', { ...OLD_HOOK_ARGS, tags: ['case', 'x'] }, http()],
    ['인자가 더 있음', { ...OLD_HOOK_ARGS, project_id: 'p' }, http()],
    ['이름을 밝힌 클라이언트', OLD_HOOK_ARGS, http(named('claude-code'))],
    ['다른 길', OLD_HOOK_ARGS, { transport: 'rest' } as ToolAuditContext],
    ['인자 없음', undefined, http()],
  ])('직접 부른 recall 은 표시하지 않는다: %s', (_label, args, context) => {
    expect(searchCallerOf('recall', args, context)).toBeUndefined();
  });

  it('recall 이 아니면 짐작하지 않는다', () => {
    expect(searchCallerOf('memory_injection', OLD_HOOK_ARGS, http())).toBeUndefined();
  });
});

describe('readCallerMeta', () => {
  it('아는 값만 받는다', () => {
    expect(readCallerMeta({ 'memento/caller': 'hook' })).toBe('hook');
    expect(readCallerMeta({ 'memento/caller': 'other' })).toBeUndefined();
    expect(readCallerMeta(undefined)).toBeUndefined();
  });
});
