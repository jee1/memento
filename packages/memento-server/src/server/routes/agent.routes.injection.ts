import { selectInjectionRecordIds, type CallerMemoryScope, type PersistedAgentEventInput } from '@memento/core';
import type Database from 'better-sqlite3';
import { parsePayload, safeNumber, safeRecord } from './agent.routes.utils.js';

export function initialInjectionQuery(prepared: PersistedAgentEventInput): string {
  const payload = parsePayload(prepared);
  if (typeof payload.initial_context === 'string' && payload.initial_context.trim()) {
    return payload.initial_context.trim();
  }
  if (typeof payload.working_directory === 'string' && payload.working_directory.trim()) {
    return payload.working_directory.trim();
  }
  return prepared.scope.processId ?? prepared.scope.projectId ?? 'session start';
}

export function injectionScope(prepared: PersistedAgentEventInput) {
  return {
    ownerId: prepared.scope.ownerId ?? null,
    projectId: prepared.scope.projectId,
    processId: prepared.scope.processId,
    sessionId: prepared.sessionId,
  };
}

function inReaderScope(db: Database.Database, scope: CallerMemoryScope, items: unknown[]): unknown[] {
  const idOf = (item: unknown) => safeRecord(item).memory_id;
  const visible = selectInjectionRecordIds(db, scope, items.map(idOf).filter((id): id is string => typeof id === 'string'));
  return items.filter((item) => visible.has(idOf(item) as string));
}

/** `readerScope` 는 읽는 토큰의 범위(callerMemoryScope). 묶인 토큰이 읽으면 고른 항목과 제외 항목을 세션 주입과 같은 범위(inInjectionRecordScope)로 거른다. */
export function buildInjectionDetails(
  db: Database.Database,
  sessionId: string,
  readerScope: CallerMemoryScope = {},
): { injections: Array<Record<string, unknown>>; degraded: boolean } {
  const rows = db.prepare(`
    SELECT event_type, created_at, extra_data
    FROM telemetry_events
    WHERE event_type IN ('agent.injection.completed', 'agent.injection.used')
      AND json_extract(extra_data, '$.session_id') = ?
      -- 이 세션 행이 생긴 뒤의 기록만 읽는다
      AND julianday(created_at) >= julianday((SELECT created_at FROM agent_session WHERE id = ?))
    ORDER BY created_at, id
  `).all(sessionId, sessionId) as Array<{
    event_type: string;
    created_at: string;
    extra_data: string | null;
  }>;
  const injections = new Map<string, {
    completed?: Record<string, unknown>;
    usedMemoryIds: Set<string>;
    createdAt: string;
  }>();
  let degraded = false;
  for (const row of rows) {
    try {
      const data = safeRecord(JSON.parse(row.extra_data ?? '{}'));
      const injectionId = typeof data.injection_id === 'string' ? data.injection_id : '';
      if (!injectionId) {
        degraded = true;
        continue;
      }
      const entry = injections.get(injectionId) ?? {
        usedMemoryIds: new Set<string>(),
        createdAt: row.created_at,
      };
      if (row.event_type === 'agent.injection.completed') {
        entry.completed = data;
      } else if (Array.isArray(data.used_memory_ids)) {
        for (const memoryId of data.used_memory_ids) {
          if (typeof memoryId === 'string') entry.usedMemoryIds.add(memoryId);
        }
      }
      injections.set(injectionId, entry);
    } catch {
      degraded = true;
    }
  }

  return {
    injections: [...injections.entries()].map(([injectionId, entry]) => {
      const completed = entry.completed ?? {};
      const picked = Array.isArray(completed.selected) ? completed.selected : [];
      const recorded = Array.isArray(completed.exclusions) ? completed.exclusions : [];
      const unbound = Object.keys(readerScope).length === 0;
      const selected = unbound ? picked : inReaderScope(db, readerScope, picked);
      const exclusions = unbound ? recorded : inReaderScope(db, readerScope, recorded);
      const candidates = [
        ...selected.map((item) => {
          const candidate = safeRecord(item);
          const memoryId = typeof candidate.memory_id === 'string' ? candidate.memory_id : '';
          return {
            memory_id: memoryId,
            decision: 'selected',
            score: safeNumber(candidate.score),
            token_estimate: safeNumber(candidate.token_estimate),
            reason: typeof candidate.selection_reason === 'string'
              ? candidate.selection_reason
              : null,
            used: entry.usedMemoryIds.has(memoryId),
          };
        }),
        ...exclusions.map((item) => {
          const candidate = safeRecord(item);
          const memoryId = typeof candidate.memory_id === 'string' ? candidate.memory_id : '';
          return {
            memory_id: memoryId,
            decision: 'excluded',
            score: safeNumber(candidate.score),
            token_estimate: safeNumber(candidate.token_estimate),
            reason: typeof candidate.reason === 'string' ? candidate.reason : null,
            used: entry.usedMemoryIds.has(memoryId),
          };
        }),
      ];
      // token_used 는 고른 항목의 estimate 합(첨부 위치를 실었으면 그 몫까지)이라, 거른 항목의 몫은 빼고 돌려준다.
      const hidden = picked.filter((item) => !selected.includes(item));
      const hiddenTokens = hidden.reduce<number>((sum, item) => sum + (safeNumber(safeRecord(item).token_estimate) ?? 0), 0);
      const recordedTokens = safeNumber(completed.token_used);
      return {
        injection_id: injectionId,
        session_id: sessionId,
        trigger: typeof completed.trigger === 'string' ? completed.trigger : null,
        status: Array.isArray(completed.degraded_reasons)
          && completed.degraded_reasons.length > 0
          ? 'degraded'
          : candidates.length > 0 ? 'ok' : 'empty',
        created_at: entry.createdAt,
        token_budget: safeNumber(completed.token_budget),
        token_used: recordedTokens === null ? null : Math.max(0, recordedTokens - hiddenTokens),
        degraded_reasons: Array.isArray(completed.degraded_reasons)
          ? completed.degraded_reasons.filter((item): item is string => typeof item === 'string')
          : [],
        candidates,
      };
    }),
    degraded,
  };
}
