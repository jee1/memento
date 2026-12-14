/**
 * Caller scope for token-bound agents (#1094).
 *
 * Scope derives only from ToolContext.boundAgentId (the API-token binding) —
 * never from client params or the self-declared agentId (header/env). Unbound
 * callers keep legacy unscoped access. A memory the caller does not own is
 * reported exactly like a missing one, so other owners' ids cannot be probed.
 */

import type { ToolContext } from './types.js';
import { buildMemoryFilterSql } from '../shared/utils/memory-filter-sql.js';
import { buildIntrospectionHint } from '../shared/constants/introspection-constants.js';
import {
  callerMemoryScopeSql,
  ownerScope,
  selectIdsInScope,
  selectCurrentIdsInScope,
  type CallerMemoryScope,
} from '../shared/utils/owned-ids.js';

type ScopeContext = Pick<ToolContext, 'boundAgentId'>;
type ProjectScopeContext = Pick<ToolContext, 'boundProjectId'>;

/** `AND <column> IS ?` for bound project callers, empty for unbound ones (#1094). */
export function callerProjectClause(
  context: ProjectScopeContext,
  column = 'project_id',
): { sql: string; params: string[] } {
  return context.boundProjectId
    ? { sql: ` AND ${column} IS ?`, params: [context.boundProjectId] }
    : { sql: '', params: [] };
}

/** Owner and project the caller is bound to; `{}` for unbound callers. */
export function callerMemoryScope(context: {
  boundAgentId?: string | null;
  boundProjectId?: string | null;
}): CallerMemoryScope {
  return {
    ...(context.boundAgentId ? { owner_id: context.boundAgentId } : {}),
    ...(context.boundProjectId ? { project_id: context.boundProjectId } : {}),
  };
}

type VisibleScopeContext = Pick<ToolContext, 'boundAgentId' | 'boundProjectId'>;

/**
 * 통계, 집계 조회가 받는 범위. 묶인 호출은 묶인 owner, project 이고 클라이언트가 보낸 owner 는 보지 않는다.
 * 묶이지 않은 호출은 요청한 owner, 없으면 전체다.
 */
export function callerAggregateScope(
  context: VisibleScopeContext,
  requestedOwnerId: string | null | undefined,
): CallerMemoryScope {
  const bound = callerMemoryScope(context);
  if (Object.keys(bound).length > 0) return bound;
  return ownerScope(requestedOwnerId);
}

/** 범위로 나눌 수 없는 전역 값(알림, 전역 캐시, 게이트 기준)은 묶이지 않은 호출에만 읽어 준다. */
export function unboundOnly<T>(context: VisibleScopeContext, read: () => T): T | undefined {
  return Object.keys(callerMemoryScope(context)).length > 0 ? undefined : read();
}

/** 인트로스펙션 스캔은 범위로 나뉘지 않은 값이라 묶이지 않은 호출에만 힌트로 싣는다. */
export function callerIntrospectionHint(
  context: VisibleScopeContext & Pick<ToolContext, 'services'>,
): ReturnType<typeof buildIntrospectionHint> {
  return unboundOnly(context, () => buildIntrospectionHint(context.services.introspectionScanCache?.get()));
}

/** `AND owner_id IS ? AND project_id IS ?` for the caller's bound owner and project, empty for unbound callers. Deleted rows stay visible. */
export function callerScopeClause(context: VisibleScopeContext): { sql: string; params: string[] } {
  return callerMemoryScopeSql(callerMemoryScope(context));
}

/** `AND <live> AND owner_id IS ? AND project_id IS ?` for `memory_item` rows the caller may read. */
export function callerVisibleClause(context: VisibleScopeContext): { sql: string; params: string[] } {
  const scope = callerMemoryScopeSql(callerMemoryScope(context));
  return { sql: ` AND COALESCE(is_deleted, 0) = 0${scope.sql}`, params: scope.params };
}

/** The subset of `ids` that are live and inside the caller's bound owner and project. */
function filterCallerVisibleIds(
  context: VisibleScopeContext & Pick<ToolContext, 'db'>,
  ids: readonly string[],
): Set<string> {
  return selectIdsInScope(context.db, callerMemoryScope(context), ids);
}

/** Current-state reads compose the shared caller scope with the supersede predicate. */
export function callerCurrentClause(context: VisibleScopeContext, includeSuperseded = false) {
  const visible = callerVisibleClause(context);
  const { clauses, params } = buildMemoryFilterSql({ include_superseded: includeSuperseded }, { itemAlias: 'mi' });
  return {
    sql: visible.sql + clauses.map(clause => ` AND ${clause}`).join(''),
    params: [...visible.params, ...params],
  };
}

/** Explicit history retains caller scope and deletion checks. */
export function filterCallerCurrentIds(
  context: VisibleScopeContext & Pick<ToolContext, 'db'>,
  ids: readonly string[],
  includeSuperseded = false,
): Set<string> {
  if (includeSuperseded) return filterCallerVisibleIds(context, ids);
  return selectCurrentIdsInScope(context.db, callerMemoryScope(context), ids);
}

/** The subset of `ids` that are live and inside the caller's bound owner and project. Unbound callers keep every id. */
export function filterCallerOwnedIds(
  context: VisibleScopeContext & Pick<ToolContext, 'db'>,
  ids: readonly string[],
): Set<string> {
  if (!context.boundAgentId && !context.boundProjectId) return new Set(ids);
  return filterCallerVisibleIds(context, ids);
}

/** The subset of `ids` the caller owns and may read bodies of (`canReadMemories !== false`). */
export function filterCallerReadableOwnedIds(
  context: Pick<ToolContext, 'boundAgentId' | 'boundProjectId' | 'db' | 'canReadMemories'>,
  ids: readonly string[],
): Set<string> {
  if (context.canReadMemories === false) return new Set();
  // 프로젝트에만 묶인 토큰은 agent 소유가 없다. 운영자 첨부 경로를 싣지 않도록 소유한 기억이 없다고 본다
  if (context.boundProjectId && !context.boundAgentId) return new Set();
  return filterCallerOwnedIds(context, ids);
}

/**
 * Agent slot (anchors, attribution) the caller may act as. Bound callers are
 * pinned to their own agent; `'default'` is the schemas' fallback value and
 * maps to the bound agent.
 */
export function resolveCallerAgentId(context: ScopeContext, requested: string): string;
export function resolveCallerAgentId(context: ScopeContext, requested: string | undefined): string | undefined;
export function resolveCallerAgentId(context: ScopeContext, requested: string | undefined): string | undefined {
  if (!context.boundAgentId) return requested;
  if (requested && requested !== 'default' && requested !== context.boundAgentId) {
    throw new Error(`agent_id '${requested}' does not match the token-bound agent`);
  }
  return context.boundAgentId;
}

/**
 * Anchor slots and core/vault memory are keyed by agent and have no project column.
 * A token bound only to a project has no agent of its own, so it has none of them.
 */
export function callerHasAgentSlots(context: ScopeContext & ProjectScopeContext): boolean {
  return Boolean(context.boundAgentId) || !context.boundProjectId;
}
