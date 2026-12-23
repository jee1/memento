import type Database from 'better-sqlite3';
import type { HybridSearchEngine } from '../../search/index.js';
import { attachmentFreeContents } from '../../memory/index.js';
import type { MemoryType, PrivacyScope } from '../../../shared/types/memory.types.js';
import type { MemorySearchFilters } from '../../../shared/types/search.types.js';
import { supersedeByActiveTargetSql } from '../../../shared/utils/memory-filter-sql.js';
import type { CallerMemoryScope } from '../../../shared/utils/owned-ids.js';
import type {
  AgentContextCandidate,
  AgentContextRecallSource,
  AgentContextScope,
  AgentContextSourceResult,
} from './agent-context-recall-service.js';
import { clamp01 } from '../../../shared/utils/clamp.js';

export interface SqliteHybridAgentContextSourceOptions {
  db: Database.Database;
  hybridSearchEngine: HybridSearchEngine;
}

export class SqliteHybridAgentContextSource implements AgentContextRecallSource {
  readonly name = 'hybrid-search';
  private readonly db: Database.Database;
  private readonly hybridSearchEngine: HybridSearchEngine;

  constructor(options: SqliteHybridAgentContextSourceOptions) {
    this.db = options.db;
    this.hybridSearchEngine = options.hybridSearchEngine;
  }

  async recall(input: {
    query: string;
    scope: AgentContextScope;
    limit: number;
    itemScope?: CallerMemoryScope;
  }): Promise<AgentContextSourceResult> {
    const searches = scopeSearchFilters(input.scope, input.itemScope?.owner_id).map((filters) =>
      this.hybridSearchEngine.search(this.db, {
        query: input.query,
        filters,
        limit: input.limit,
        vectorWeight: 0.7,
        textWeight: 0.3,
      }),
    );
    const results = await Promise.all(searches);
    const bestHits = new Map<string, number>();
    for (const result of results) {
      for (const item of result.items) {
        bestHits.set(item.id, Math.max(bestHits.get(item.id) ?? 0, item.finalScore));
      }
    }

    const rows = this.loadMemoryRows([...bestHits.keys()]);
    const hidden = attachmentFreeContents(this.db, rows);
    const items = rows
      .map((row): AgentContextCandidate | null => {
        const type = asMemoryType(row.type);
        const privacyScope = asPrivacyScope(row.privacy_scope);
        if (!type || !privacyScope) {
          return null;
        }
        return {
          id: row.id,
          content: hidden.get(row.id) ?? row.content,
          ...(hidden.has(row.id) ? { attachmentTextHidden: true as const } : {}),
          type,
          relevance: bestHits.get(row.id) ?? 0,
          importance: row.importance,
          createdAt: row.created_at,
          provenanceConfidence: clamp01(row.confidence ?? Number.NaN, 0.5),
          privacyScope,
          ownerId: row.owner_id,
          projectId: row.project_id,
          processId: row.process_id,
          sessionId: row.session_id,
          topics: parseTags(row.tags),
        };
      })
      .filter((item): item is AgentContextCandidate => item !== null)
      .sort((a, b) => b.relevance - a.relevance || a.id.localeCompare(b.id));

    return {
      items,
      ...(results.some((result) =>
        result.fallback_used === true || result.tfidf_query_embedding_fallback === true
      )
        ? {
            degradedReason: {
              code: 'search_fallback' as const,
              message: 'hybrid search used a fallback path',
            },
          }
        : {}),
    };
  }

  private loadMemoryRows(ids: string[]): MemoryRow[] {
    if (ids.length === 0) {
      return [];
    }
    const placeholders = ids.map(() => '?').join(', ');
    return this.db.prepare(`
      SELECT
        id, type, content, importance, privacy_scope,
        owner_id, project_id, process_id, session_id,
        confidence, created_at, tags
      FROM memory_item mi
      WHERE id IN (${placeholders})
        AND COALESCE(mi.is_deleted, 0) = 0
        AND NOT ${supersedeByActiveTargetSql('mi')}
    `).all(...ids) as MemoryRow[];
  }
}

interface MemoryRow {
  id: string;
  type: string;
  content: string;
  importance: number;
  privacy_scope: string;
  owner_id: string | null;
  project_id: string | null;
  process_id: string | null;
  session_id: string | null;
  confidence: number | null;
  created_at: string;
  tags: string | null;
}

/** `owner` 는 검색을 좁힐 owner(itemScope). 있으면 project 안 team, public 공유도 그 owner 로 좁힌다. */
function scopeSearchFilters(scope: AgentContextScope, owner?: string): MemorySearchFilters[] {
  const filters: MemorySearchFilters[] = [];
  if (scope.projectId) {
    filters.push(
      {
        privacy_scope: ['private'],
        ...ownerFilter(scope.ownerId),
        project_id: scope.projectId,
      },
      {
        privacy_scope: ['team'],
        project_id: scope.projectId,
        ...(owner ? { owner_id: owner } : {}),
      },
      {
        privacy_scope: ['public'],
        project_id: scope.projectId,
        ...(owner ? { owner_id: owner } : {}),
      },
    );
  }
  filters.push(
    // project 가 있는 private 은 세션 project 의 것만 고르므로(위 검색) 여기서는 project 없는 것만 찾는다
    { privacy_scope: ['private'], ...ownerFilter(scope.ownerId), project_absent: true },
    // public 은 다른 project 의 것도 같은 세션, process 이면 고른다. project 없는 것은 따로 찾아 밀리지 않게 한다
    { privacy_scope: ['public'], ...ownerFilter(scope.ownerId) },
    { privacy_scope: ['public'], ...ownerFilter(scope.ownerId), project_absent: true },
  );
  return filters;
}

/** 세션의 owner 로 검색을 좁힌다. owner 없는 세션은 owner 없는 행만 찾는다. */
function ownerFilter(ownerId: string | null): Pick<MemorySearchFilters, 'owner_id' | 'owner_absent'> {
  return ownerId ? { owner_id: ownerId } : { owner_absent: true };
}

function asMemoryType(value: string): MemoryType | null {
  return value === 'working'
    || value === 'episodic'
    || value === 'semantic'
    || value === 'procedural'
    ? value
    : null;
}

function asPrivacyScope(value: string): PrivacyScope | null {
  return value === 'private' || value === 'team' || value === 'public'
    ? value
    : null;
}

function parseTags(value: string | null): string[] {
  if (!value) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}
