/**
 * 검색 SQL 빌더 (search() closure에서 추출)
 */

import { buildMemoryFilterSql } from '../../../../shared/utils/memory-filter-sql.js';
import type { BuildSearchStatementParams, BuildSearchStatementResult } from './search-engine.types.js';

import { toNfd } from '../../../../shared/utils/unicode-nfc.js';
import { nfcOnlyFtsQuery } from './search-engine-fts-query.js';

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
  const rank = ftsRankExpression(nfcOnlyFtsQuery(ftsQuery));
  const sql =
    `${rank.with}SELECT m.id AS id, ${rank.rank} AS fts_rank FROM memory_item_fts ` +
    `CROSS JOIN memory_item m ON memory_item_fts.rowid = m.rowid ${rank.join} ` +
    `WHERE memory_item_fts MATCH ? AND m.id IN (${ids.map(() => '?').join(',')})`;
  return { sql, params: [...rank.params, ftsQuery, ...ids] };
}

/**
 * NFD 꼴 항은 NFD 로 저장된 행(이 변경 전의 옛 행, 받은 그대로 두는 tags)에만 있어 IDF 가 크다. 그 항까지 넣은 rank 를 쓰면
 * NFD 행(같은 글의 사본, 받침만 다른 오탐)이 NFC 정답보다 위로 간다(#2026). 그래서 NFC 항에 맞은 행은 NFC 항만의 rank
 * (NFD 행이 없는 DB 에서는 이 변경 전과 같은 값)를 쓴다. NFD 항으로만 맞은 행은 rank 를 양수 1000/(1-rank) 로 바꿔
 * relevance(sigmoid)가 0 에 가깝게 한다. 텍스트 레인 순서는 NFC 로 맞은 모든 행 뒤이고, hybrid 융합에서도 텍스트 점수를
 * 거의 받지 않는다(이 변경 전에는 아예 안 맞아 0). NFD 행끼리는 bm25 가 좋은 행이 앞이다.
 * NFC 항 질의는 MATERIALIZED CTE 로 한 번만 돈다. 서브쿼리로 조인하면 SQLite 가 행마다 MATCH 를 다시 돌려 200배쯤 느렸다.
 * nfcOnlyQuery 가 없으면(NFD 항이 없는 질의) CTE 와 조인 없이 그대로의 rank 를 쓴다.
 */
function ftsRankExpression(nfcOnlyQuery: string | null): { with: string; join: string; rank: string; params: unknown[] } {
  if (nfcOnlyQuery === null) return { with: '', join: '', rank: 'memory_item_fts.rank', params: [] };
  return {
    with:
      'WITH nfc AS MATERIALIZED (SELECT rowid AS nfc_rowid, rank AS nfc_rank FROM memory_item_fts WHERE memory_item_fts MATCH ?) ',
    join: 'LEFT JOIN nfc ON nfc.nfc_rowid = memory_item_fts.rowid',
    rank: 'COALESCE(nfc.nfc_rank, 1000.0 / (1.0 - memory_item_fts.rank))',
    params: [nfcOnlyQuery],
  };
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
        const rank = ftsRankExpression(nfcOnlyFtsQuery(ftsQuery));
        sql = `
              ${rank.with}SELECT
                m.id, m.content, m.type, m.importance, m.created_at,
                COALESCE(m.last_accessed_at, m.last_accessed) AS last_accessed, m.pinned, m.tags, m.source,
                m.task_goal, m.steps, m.reflection_notes,
                m.workflow_name, m.skill_name, m.trigger_conditions,
                m.version, m.version_series_id,
                m.privacy_scope, m.origin_source, m.owner_id, m.process_id, m.session_id,
                m.num_times, m.last_mentioned_at, m.project_id,
                ${rank.rank} as fts_rank
              FROM memory_item_fts
              CROSS JOIN memory_item m ON memory_item_fts.rowid = m.rowid
              ${rank.join}
              WHERE memory_item_fts MATCH ?
            `;
        sqlParams.push(...rank.params, ftsQuery);
      }
    } else {
      const textLikes = likeWithLegacyNfd(searchQuery);

      // reflection_notes 도 받은 그대로 저장되므로 본문처럼 두 꼴로 찾는다
      const reflectionNotesCondition = buildReflectionNotesSearchCondition(db, searchQuery);
      const reflectionNotesLike = reflectionNotesCondition ? textLikes.map(() => ` OR ${reflectionNotesCondition}`).join('') : '';
      const reflectionNotesParams = reflectionNotesCondition ? textLikes : [];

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

      const reflectionNotesCondition = buildReflectionNotesSearchCondition(db, searchQuery);
      const reflectionNotesLike = reflectionNotesCondition ? ` OR ${reflectionNotesCondition}` : '';
      const reflectionNotesParams = reflectionNotesCondition ? [likeQuery] : [];

      sql += ` WHERE (m.content LIKE ?${reflectionNotesLike})`;
      sqlParams.push(likeQuery, ...reflectionNotesParams);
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
