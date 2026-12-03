import type { SupersedeVerdict } from './supersede-judge.js';

export const SUPERSEDE_CANDIDATE_LIFECYCLE_STATUSES = [
  'not_applied',
  'applied',
  'target_deleted',
  'dangling_pointer',
  'restored',
  'dismissed',
] as const;

export type SupersedeCandidateLifecycleStatus = (typeof SUPERSEDE_CANDIDATE_LIFECYCLE_STATUSES)[number];

export const SUPERSEDE_LIST_DEFAULT_VERDICTS: SupersedeVerdict[] = ['confirmed', 'partial', 'pending'];

export interface QuerySupersedeCandidatesInput {
  verdict?: SupersedeVerdict;
  project_id?: string | null;
  lifecycle_status?: SupersedeCandidateLifecycleStatus;
  /** true 면 포인터가 살아 있는데 최신 판정이 compatible 이나 partial 인 쌍만 (#1943). */
  restore_review?: boolean;
  page?: number;
  page_size?: 25 | 50;
}

export interface SupersedeCandidateFiltersApplied {
  verdict?: SupersedeVerdict | SupersedeVerdict[];
  project_id?: string | null;
  lifecycle_status?: SupersedeCandidateLifecycleStatus;
  restore_review?: boolean;
}

export interface SupersedeCandidateListItem {
  id: string;
  verdict: SupersedeVerdict;
  lifecycle_status: SupersedeCandidateLifecycleStatus;
  /** 포인터가 이 쌍에 살아 있는데 최신 판정이 compatible 이나 partial 이면 true. 되돌릴지 검토한다 (#1943). */
  restore_review: boolean;
  /** 현재 옛 기억 행의 superseded_by. 복원 API 의 expected_new_memory_id 와 맞춘다. */
  old_superseded_by: string | null;
  project_id: string | null;
  memory_type: string;
  old_memory_id: string;
  new_memory_id: string;
  old_content_preview: string;
  new_content_preview: string;
  rationale: string;
  evidence_quote: string | null;
  /** 옛 기억 본문 쪽 근거 인용 (#1943). 그 전 판정은 null. */
  old_evidence_quote: string | null;
  provider: string;
  model: string;
  judged_at: string;
  dismissed_at: string | null;
  supersede_apply_enabled: boolean;
}

export interface SupersedeCandidatePagination {
  page: number;
  page_size: number;
  total_count: number;
  total_pages: number;
  has_prev: boolean;
  has_next: boolean;
}

export interface SupersedeCandidatesQueryResult {
  candidates: SupersedeCandidateListItem[];
  pagination: SupersedeCandidatePagination;
  filters_applied: SupersedeCandidateFiltersApplied;
}
