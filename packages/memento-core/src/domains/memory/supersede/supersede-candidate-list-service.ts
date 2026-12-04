import type Database from 'better-sqlite3';
import { mementoConfig } from '../../../shared/config/index.js';
import {
  buildSupersedeCandidateCountSql,
  buildSupersedeCandidateListSql,
  buildSupersedeCandidateSelectSql,
  mapSupersedeCandidateListRow,
} from './supersede-candidate-list-query.js';
import type {
  QuerySupersedeCandidatesInput,
  SupersedeCandidatePagination,
  SupersedeCandidatesQueryResult,
} from './supersede-candidate-list.types.js';

function buildPagination(page: number, pageSize: 25 | 50, totalCount: number): SupersedeCandidatePagination {
  const totalPages = totalCount === 0 ? 0 : Math.ceil(totalCount / pageSize);
  return {
    page,
    page_size: pageSize,
    total_count: totalCount,
    total_pages: totalPages,
    has_prev: totalCount > 0 && page > 1,
    has_next: totalPages > 0 && page < totalPages,
  };
}

/**
 * 복원 검토만 거를 때(#1943): 「숨김 유지」 결정의 해시 비교가 JS 에 있어 SQL 로 기본 조건만 거른 뒤
 * 전부 읽어 JS 에서 마저 거르고 쪽을 나눈다.
 * ponytail: 복원 검토 후보는 많아야 수십 건이라 전부 읽는다. 수천 건이 되면 해시 칸을 표에 둔다.
 */
function queryRestoreReview(
  db: Database.Database,
  built: ReturnType<typeof buildSupersedeCandidateListSql>,
  page: number,
  pageSize: 25 | 50,
  applyEnabled: boolean,
): SupersedeCandidatesQueryResult {
  // LIMIT -1 은 SQLite 에서 제한 없음이다. COUNT 와 따로 읽으면 그 사이에 들어온 행 때문에 한 건이 잘린다.
  const select = buildSupersedeCandidateSelectSql(built, { page: 1, page_size: -1 });
  const matched = (db.prepare(select.sql).all(select.params) as Record<string, unknown>[])
    .map((row) => mapSupersedeCandidateListRow(row, applyEnabled))
    .filter((row) => row.restore_review);
  const pagination = buildPagination(page, pageSize, matched.length);
  return {
    candidates: matched.slice((page - 1) * pageSize, page * pageSize),
    pagination,
    filters_applied: built.filtersApplied,
  };
}

export function querySupersedeCandidates(
  db: Database.Database,
  input: QuerySupersedeCandidatesInput,
): SupersedeCandidatesQueryResult {
  const pageSize = input.page_size ?? 25;
  const page = input.page ?? 1;
  const built = buildSupersedeCandidateListSql(input);
  const applyEnabled = mementoConfig.supersedeApplyEnabled;
  if (input.restore_review === true) {
    return queryRestoreReview(db, built, page, pageSize, applyEnabled);
  }
  const countRow = db.prepare(buildSupersedeCandidateCountSql(built).sql).get(built.params) as { count?: number };
  const totalCount = Number(countRow?.count ?? 0);
  const pagination = buildPagination(page, pageSize, totalCount);

  if (pagination.total_pages > 0 && page > pagination.total_pages) {
    return { candidates: [], pagination, filters_applied: built.filtersApplied };
  }

  const select = buildSupersedeCandidateSelectSql(built, { page, page_size: pageSize });
  const rows = db.prepare(select.sql).all(select.params) as Record<string, unknown>[];
  return {
    candidates: rows.map((row) => mapSupersedeCandidateListRow(row, applyEnabled)),
    pagination,
    filters_applied: built.filtersApplied,
  };
}
