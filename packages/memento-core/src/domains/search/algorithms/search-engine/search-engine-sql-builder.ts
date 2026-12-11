/**
 * 검색 SQL 빌더 (search() closure에서 추출)
 */

import { buildMemoryFilterSql } from '../../../../shared/utils/memory-filter-sql.js';
import type { BuildSearchStatementParams, BuildSearchStatementResult } from './search-engine.types.js';

import { toNfd } from '../../../../shared/utils/unicode-nfc.js';

/** LIKE 대체 경로의 본문 패턴. 검색어는 NFC 로 들어오므로 이 변경 전에 NFD 로 저장된 행도 찾도록 NFD 꼴을 함께 둔다 (#2026) */
function likeWithLegacyNfd(searchQuery: string): string[] {
  return [...new Set([`%${searchQuery}%`, `%${toNfd(searchQuery)}%`])];
}


/**
 * 텍스트 레인과 같은 FTS5 MATCH 로 주어진 기억들만 채점한다 (#1814, 벡터 전용 후보의 BM25 백필).
 * 후보는 `m.id IN` 으로 거른다. `memory_item_fts.rowid IN (서브쿼리)` 로 쓰면 SQLite 가 후보마다 MATCH 를
 * 다시 평가해 후보 100건에서 20배쯤 느렸다.
 */
export function buildFtsRankForIdsStatement(ftsQuery: string, ids: string[]): { sql: string; params: unknown[] } {
  const sql =
    'SELECT m.id AS id, memory_item_fts.rank AS fts_rank FROM memory_item_fts ' +
    'CROSS JOIN memory_item m ON memory_item_fts.rowid = m.rowid ' +
    `WHERE memory_item_fts MATCH ? AND m.id IN (${ids.map(() => '?').join(',')})`;
  return { sql, params: [ftsQuery, ...ids] };
}

export async function buildSearchStatement(
  params: BuildSearchStatementParams
): Promise<BuildSearchStatementResult> {
  const {
    db,
    searchQuery,
    filters,
    limit,
    hasIdFilter,
    preferFts,
    checkFTS5Availability,
    buildFTSQuery,
    buildReflectionNotesSearchCondition,
  } = params;

  let sql: string;
  const sqlParams: unknown[] = [];
  let usedFtsQuery = false;

  if (!hasIdFilter && searchQuery.trim().length > 0) {
    const ftsAvailable = preferFts ? await checkFTS5Availability(db) : false;

    if (ftsAvailable) {
      const ftsQuery = buildFTSQuery(searchQuery);

      if (ftsQuery === '""' || ftsQuery.length === 0) {
        sql = `
              SELECT
                m.id, m.content, m.type, m.importance, m.created_at,
                COALESCE(m.last_accessed_at, m.last_accessed) AS last_accessed, m.pinned, m.tags, m.source,
                m.task_goal, m.steps, m.reflection_notes,
                m.workflow_name, m.skill_name, m.trigger_conditions,
                m.version, m.version_series_id,
                m.privacy_scope, m.origin_source, m.owner_id, m.process_id, m.session_id,
                m.num_times, m.last_mentioned_at, m.project_id,
                0 as fts_rank
              FROM memory_item m
            `;
      } else {
        usedFtsQuery = true;
        // CROSS JOIN 은 SQLite 에서 조인 순서를 고정한다. 통계가 낡아도 FTS 를 먼저 읽고 rowid 로 붙는다 (#1971).
        sql = `
              SELECT
                m.id, m.content, m.type, m.importance, m.created_at,
                COALESCE(m.last_accessed_at, m.last_accessed) AS last_accessed, m.pinned, m.tags, m.source,
                m.task_goal, m.steps, m.reflection_notes,
                m.workflow_name, m.skill_name, m.trigger_conditions,
                m.version, m.version_series_id,
                m.privacy_scope, m.origin_source, m.owner_id, m.process_id, m.session_id,
                m.num_times, m.last_mentioned_at, m.project_id,
                memory_item_fts.rank as fts_rank
              FROM memory_item_fts
              CROSS JOIN memory_item m ON memory_item_fts.rowid = m.rowid
              WHERE memory_item_fts MATCH ?
            `;
        sqlParams.push(ftsQuery);
      }
    } else {
      const likeQuery = `%${searchQuery}%`;
      const textLikes = likeWithLegacyNfd(searchQuery);

      const reflectionNotesCondition = buildReflectionNotesSearchCondition(db, searchQuery);
      const reflectionNotesLike = reflectionNotesCondition ? ` OR ${reflectionNotesCondition}` : '';
      const reflectionNotesParams = reflectionNotesCondition ? [likeQuery] : [];

      sql = `
            SELECT
              m.id, m.content, m.type, m.importance, m.created_at,
              COALESCE(m.last_accessed_at, m.last_accessed) AS last_accessed, m.pinned, m.tags, m.source,
              m.task_goal, m.steps, m.reflection_notes,
              m.workflow_name, m.skill_name, m.trigger_conditions,
              m.version, m.version_series_id,
              m.privacy_scope, m.origin_source, m.owner_id, m.process_id, m.session_id,
              m.num_times, m.last_mentioned_at, m.project_id,
              0 as fts_rank
            FROM memory_item m
            WHERE (${textLikes.map(() => 'm.content LIKE ? OR m.tags LIKE ? OR m.source LIKE ?').join(' OR ')}${reflectionNotesLike})`;
      sqlParams.push(...textLikes.flatMap((like) => [like, like, like]), ...reflectionNotesParams);
    }
  } else {
    sql = `
          SELECT
            m.id, m.content, m.type, m.importance, m.created_at,
            COALESCE(m.last_accessed_at, m.last_accessed) AS last_accessed, m.pinned, m.tags, m.source,
            m.task_goal, m.steps, m.reflection_notes,
            m.workflow_name, m.skill_name, m.trigger_conditions,
            m.version, m.version_series_id,
            m.privacy_scope, m.origin_source, m.owner_id, m.process_id, m.session_id,
            m.num_times, m.last_mentioned_at, m.project_id,
            0 as fts_rank
          FROM memory_item m
        `;

    if (!hasIdFilter && searchQuery.trim().length > 0) {
      const likeQuery = `%${searchQuery}%`;
      const textLikes = likeWithLegacyNfd(searchQuery);

      const reflectionNotesCondition = buildReflectionNotesSearchCondition(db, searchQuery);
      const reflectionNotesLike = reflectionNotesCondition ? ` OR ${reflectionNotesCondition}` : '';
      const reflectionNotesParams = reflectionNotesCondition ? [likeQuery] : [];

      sql += ` WHERE (${textLikes.map(() => 'm.content LIKE ?').join(' OR ')}${reflectionNotesLike})`;
      sqlParams.push(...textLikes, ...reflectionNotesParams);
    }
  }

  const conditions: string[] = ['(COALESCE(m.is_deleted, 0) = 0)'];
  const { clauses: filterClauses, params: filterParams } = buildMemoryFilterSql(filters, { itemAlias: 'm' });
  conditions.push(...filterClauses);
  sqlParams.push(...filterParams);

  if (conditions.length > 0) {
    const whereClause = sql.includes('WHERE') ? ' AND ' : ' WHERE ';
    sql += `${whereClause}${conditions.join(' AND ')}`;
  }

  sql += ' ORDER BY fts_rank ASC, m.created_at DESC LIMIT ?';
  sqlParams.push(limit * 3);

  return { sql, params: sqlParams, usedFtsQuery };
}
