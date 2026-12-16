/**
 * Caller scope for token-bound agents (#1094).
 *
 * Scope derives only from ToolContext.boundAgentId (the API-token binding) —
 * never from client params or the self-declared agentId (header/env). Unbound
 * callers keep legacy unscoped access. A memory the caller does not own is
 * reported exactly like a missing one, so other owners' ids cannot be probed.
 */

import { ToolInputValidationError } from '../shared/errors/tool-input-validation-error.js';
import type { ToolContext } from './types.js';
import { mementoConfig } from '../shared/config/index.js';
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
/** 토큰에 묶인 agent, project. 서버 경계(감사 기록, 인자 검사)는 ToolContext 없이 이 둘만 넘긴다. */
type BoundScope = { boundAgentId?: string | null; boundProjectId?: string | null };

/**
 * 쓰기 규칙(owner 를 비우고 고르지 못하게 함)이 따르는 project 바인딩. project 범위를 끈 설치
 * (MEMENTO_PROJECT_SCOPE_ENABLED=false)에서는 없다: 그 설치의 쓰기는 묶이지 않은 호출과 같다.
 */
export function projectWriteBinding(boundProjectId: string | null | undefined): string | null {
  return boundProjectId && mementoConfig.projectScopeEnabled ? boundProjectId : null;
}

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
    throw new ToolInputValidationError(`agent_id '${requested}' does not match the token-bound agent`);
  }
  return context.boundAgentId;
}

/**
 * 새 행과 이벤트(기억, telemetry, audit, feedback)에 적는 owner. 묶인 호출은 묶인 범위에서만 정한다:
 * agent 에 묶이면 그 agent, project 에만 묶이면 owner 가 없다(null). 클라이언트가 고른 값(인자, agent 헤더)은
 * 묶이지 않은 호출에만 쓴다. `requested` 가 묶인 agent 와 다르면 resolveCallerAgentId 처럼 던진다.
 */
export function callerRecordOwnerId(
  context: BoundScope,
  requested: string | null | undefined,
  fallback?: string | null,
): string | null {
  const boundAgentId = context.boundAgentId;
  if (boundAgentId) return resolveCallerAgentId({ boundAgentId }, requested ?? 'default');
  if (projectWriteBinding(context.boundProjectId)) return null;
  return requested ?? fallback ?? null;
}

/**
 * 묶인 범위 인자(owner, project)를 묶인 값으로 고정한 결과. 값의 꼴과 무관하게 담긴 값이 모두 묶인 값이면
 * 묶인 값 하나를, 다른 값이 하나라도 있으면 undefined(불일치)를 돌려준다.
 * project 에만 묶인 쓰기는 bound 가 null 이라 null 이 통과 값이다. 불일치는 `=== undefined` 로 가린다.
 * 검사와 처리기가 같은 값을 보도록 검사를 지난 인자는 이 결과로 덮어쓴다.
 */
export function pinnedBoundValue<T extends string | null>(value: unknown, bound: T): T | undefined {
  const values: unknown[] = value === undefined || value === null ? [] : Array.isArray(value) ? value : [value];
  return values.every((v) => v === bound) ? bound : undefined;
}

const OWNER_ARGUMENTS = ['owner_id', 'agent_id', 'ownerId', 'agentId'] as const;

/**
 * 묶인 호출이 인자(최상위와 `context`)로 고른 owner 가 그 호출이 쓸 수 있는 owner 와 다르면 그 인자 이름.
 * agent 에 묶인 토큰은 모든 도구에서 자기 agent 만 고를 수 있다. project 에만 묶인 토큰은 owner 가 없어
 * 쓰는 도구에서 owner 를 고를 수 없다. 읽는 도구의 owner 필터는 project 안을 좁힐 뿐이라 그대로 둔다.
 */
export function boundOwnerArgumentMismatch(
  context: BoundScope,
  args: Record<string, unknown>,
  writes: boolean,
): string | null {
  if (!context.boundAgentId && !(projectWriteBinding(context.boundProjectId) && writes)) return null;
  const allowed = context.boundAgentId ?? null;
  const nested = args.context && typeof args.context === 'object' && !Array.isArray(args.context)
    ? (args.context as Record<string, unknown>)
    : {};
  for (const record of [args, nested]) {
    for (const key of OWNER_ARGUMENTS) {
      if (pinnedBoundValue(record[key], allowed) === undefined) return key;
    }
  }
  return null;
}

/**
 * Anchor slots and core/vault memory are keyed by agent and have no project column.
 * A token bound only to a project has no agent of its own, so it has none of them.
 */
export function callerHasAgentSlots(context: ScopeContext & ProjectScopeContext): boolean {
  return Boolean(context.boundAgentId) || !context.boundProjectId;
}
