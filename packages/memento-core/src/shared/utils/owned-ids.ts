/**
 * Owner filter shared by the tool-layer caller scope and domain services (#1342).
 */

import type Database from 'better-sqlite3';
import { buildMemoryFilterSql } from './memory-filter-sql.js';

/**
 * Memories a caller may read. Token-bound callers carry their bound owner and project;
 * unbound callers pass `{}` to state legacy unscoped access explicitly (#1094).
 */
export interface CallerMemoryScope {
  readonly owner_id?: string;
  readonly project_id?: string;
}

/** Scope of one requested owner; `{}` (every owner) when none is requested. For unbound callers such as operator routes. */
export function ownerScope(ownerId: string | null | undefined): CallerMemoryScope {
  return ownerId ? { owner_id: ownerId } : {};
}

/** `AND owner_id IS ? AND project_id IS ?` for the set fields of `scope`. */
export function callerMemoryScopeSql(scope: CallerMemoryScope): { sql: string; params: string[] } {
  const sql: string[] = [];
  const params: string[] = [];
  if (scope.owner_id !== undefined) {
    sql.push(' AND owner_id IS ?');
    params.push(scope.owner_id);
  }
  if (scope.project_id !== undefined) {
    sql.push(' AND project_id IS ?');
    params.push(scope.project_id);
  }
  return { sql: sql.join(''), params };
}

/** Whether a row with this owner and project lies inside `scope`; the in-memory form of callerMemoryScopeSql. */
export function inCallerMemoryScope(scope: CallerMemoryScope, ownerId: string | null, projectId: string | null): boolean {
  return (scope.owner_id === undefined || ownerId === scope.owner_id)
    && (scope.project_id === undefined || projectId === scope.project_id);
}

/**
 * Whether a session injection for `scope` may pick a row. A caller bound to an owner takes only that owner's rows:
 * of its bound project and of no project. A caller bound only to a project takes rows of that project, of any owner.
 * Any other caller takes the rows inside its scope.
 */
export function inInjectableScope(scope: CallerMemoryScope, ownerId: string | null, projectId: string | null): boolean {
  if (scope.project_id === undefined) return inCallerMemoryScope(scope, ownerId, projectId);
  if (scope.owner_id !== undefined && ownerId !== scope.owner_id) return false;
  if (projectId === null) return scope.owner_id !== undefined;
  return projectId === scope.project_id;
}

/**
 * Whether an injection record may show a row to a caller of `scope`: a row session injection could pick for it
 * (inInjectableScope), shared rows by their privacy as injection shares them (public, team with a project), other
 * rows only of the caller's own owner. An unbound caller (`{}`) is shown every row.
 * An empty owner or project counts as none, as injection reads it.
 */
export function inInjectionRecordScope(
  scope: CallerMemoryScope,
  row: { ownerId: string | null; projectId: string | null; privacyScope: string | null },
): boolean {
  if (scope.owner_id === undefined && scope.project_id === undefined) return true;
  const ownerId = row.ownerId || null;
  const projectId = row.projectId || null;
  if (!inInjectableScope(scope, ownerId, projectId)) return false;
  if (row.privacyScope === 'public') return true;
  if (row.privacyScope === 'team') return projectId !== null;
  return ownerId === (scope.owner_id ?? null);
}

/** The subset of live `ids` an injection record may show to a caller of `scope` (inInjectionRecordScope). */
export function selectInjectionRecordIds(db: Database.Database, scope: CallerMemoryScope, ids: readonly string[]): Set<string> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Set();
  const rows = db
    .prepare(
      `SELECT id, owner_id, project_id, privacy_scope FROM memory_item
       WHERE id IN (${unique.map(() => '?').join(',')}) AND COALESCE(is_deleted, 0) = 0`,
    )
    .all(...unique) as Array<{ id: string; owner_id: string | null; project_id: string | null; privacy_scope: string | null }>;
  return new Set(rows
    .filter((row) => inInjectionRecordScope(scope, { ownerId: row.owner_id, projectId: row.project_id, privacyScope: row.privacy_scope }))
    .map((row) => row.id));
}

/** The subset of `ids` that are live (not soft-deleted) and inside `scope`. */
export function selectIdsInScope(db: Database.Database, scope: CallerMemoryScope, ids: readonly string[]): Set<string> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Set();
  const caller = callerMemoryScopeSql(scope);
  const rows = db
    .prepare(
      `SELECT id FROM memory_item
       WHERE id IN (${unique.map(() => '?').join(',')}) AND COALESCE(is_deleted, 0) = 0${caller.sql}`,
    )
    .all(...unique, ...caller.params) as Array<{ id: string }>;
  return new Set(rows.map((row) => row.id));
}

/** Current reads compose caller scope, deletion and supersede filtering; explicit history retains scope. */
export function selectCurrentIdsInScope(
  db: Database.Database,
  scope: CallerMemoryScope,
  ids: readonly string[],
  includeSuperseded = false,
): Set<string> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Set();
  const caller = callerMemoryScopeSql(scope);
  const { clauses, params } = buildMemoryFilterSql({ id: unique, include_superseded: includeSuperseded }, { itemAlias: 'mi' });
  const rows = db.prepare(`SELECT id FROM memory_item mi
    WHERE COALESCE(mi.is_deleted, 0) = 0
      AND ${clauses.join(' AND ')}${caller.sql}`).all(...params, ...caller.params) as Array<{ id: string }>;
  return new Set(rows.map(row => row.id));
}
