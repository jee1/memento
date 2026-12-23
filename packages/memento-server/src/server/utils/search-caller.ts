import { parseSearchCaller, type SearchCaller } from '@memento/core';
import type { ToolAuditContext } from '../audit-tool-dispatch.js';

/** stdio 에는 헤더가 없어 요청 `_meta` 의 `memento/caller` 로 받는다 */
export function readCallerMeta(meta: Record<string, unknown> | undefined): SearchCaller | undefined {
  return parseSearchCaller(meta?.['memento/caller']);
}

/** 표시를 보내지 않는 옛 지침 훅의 요청. 모든 판이 이 인자만 보낸다 */
const OLD_HOOK_ARGS = ['limit', 'query', 'tags', 'type'];

function isOldDirectiveHook(args: unknown, context: ToolAuditContext): boolean {
  if (context.transport !== 'mcp_http' || context.usage?.clientName !== undefined) return false;
  const given = (args ?? {}) as Record<string, unknown>;
  return Object.keys(given).sort().join() === OLD_HOOK_ARGS.join()
    && given.type === 'semantic' && given.limit === 15
    && Array.isArray(given.tags) && given.tags.length === 1 && given.tags[0] === 'case';
}

/**
 * 검색을 부른 쪽. 표시가 있으면 그대로 쓴다. 표시가 없는 옛 판은 주로 자동 검색을 하는 두 클라이언트를 알아본다:
 * 대화마다 검색하는 비서(stdio 이름)와, initialize 없이 단발로 부르는 옛 지침 훅(인자 꼴).
 * 옛 비서의 직접 검색(`assistant.recall()`)도 자동으로 보여 첨부 글이 빠진다. 가를 표시가 없어 막는 쪽을 골랐다.
 */
export function searchCallerOf(name: string, args: unknown, context: ToolAuditContext): SearchCaller | undefined {
  if (context.caller || name !== 'recall') return context.caller;
  if (context.transport === 'mcp_stdio' && context.usage?.clientName === 'memento-assistant') return 'hook';
  return isOldDirectiveHook(args, context) ? 'hook' : undefined;
}
