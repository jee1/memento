/**
 * Remember Tool — memory_item 핸들러 (working/episodic/semantic/procedural)
 * (remember-tool.ts에서 분리, #582).
 */

import { createHash } from 'crypto';
import type Database from 'better-sqlite3';
import { mementoConfig } from '../../../shared/config/index.js';
import type { MemoryTypeRequest } from '../../../shared/types/memory.types.js';
import { DatabaseUtils } from '../../../shared/utils/database.js';
import { toDbRelationType } from '../../../shared/utils/relation-type-converter.js';
import { isMemoryItemType } from '../../../shared/utils/type-guards.js';
import { getNextVersionNumber } from '../procedural/procedural-versioning.js';
import { ToolInputValidationError } from '../../../shared/errors/tool-input-validation-error.js';
import {
  MemoryVersionConflictError,
  memoryItemEffectiveVersion,
} from '../../../shared/errors/memory-version-conflict-error.js';
import type { ToolContext, ToolResult } from '../../../tools/types.js';
import type { RememberToolHost } from './remember-tool-host.js';
import type { ProceduralMemoryItem } from './remember-tool-types.js';
import { findExistingProceduralMemory } from './remember-tool-db-helpers.js';
import { prepareReflectionNotes } from './remember-tool-reflection.js';
import { launchBackgroundAugmentation } from './remember-tool-augmentation.js';
import { resolveStoredContent } from './work-record.js';
import { inheritAttachmentSources } from '../../../shared/utils/attachment-egress.js';
import { mergeOriginAttachments, withStoredSources, type AttachmentSummary } from '../attachment/attachment-body.js';
import { canRecordMergeHistory, insertMergeHistory, type MergeHistoryInput } from './remember-merge-history.js';
import type { RememberParams } from './remember-tool-schema.js';
import { createMergeJudge, type MergeJudgement } from './remember-merge-judge.js';
import { withAttachmentLocations } from '../tools/attachment-locations.js';
import {
  applyNearDupMergeInputs,
  buildRelatedMemories,
  buildRelatedPreviews,
  buildSimilarityWarningFromCandidates,
  findNearDuplicateCandidates,
  isNearDupMergeType,
  loadMemoryItemById,
  selectMergeTarget,
  type MergeTarget,
  type NearDuplicateCandidate,
  type NearDuplicateSearchResult,
  type SimilarityWarning,
} from './remember-tool-near-duplicate.js';
import { RELATED_MEMORIES_NOTE, relatedMemoriesLimit } from '../related/related-memories.js';
import { askMemoryLink, type LinkQuestion } from './remember-tool-link-question.js';
import {
  reconfirmSameContentMemory,
  type MemoryReconfirmIncoming,
  type MemoryReconfirmResult,
  type MemoryReconfirmScope,
} from '../repositories/memory-item-repository.js';
import { describingMemoryIds, transcribingMemoryIds } from '../attachment/attachment-transcription-scope.js';
import { callerMemoryScope, projectWriteBinding } from '../../../tools/caller-scope.js';
import type { CallerMemoryScope } from '../../../shared/utils/owned-ids.js';
import { enqueueAudioJob, persistAudioMemory, type AudioJobPlan } from './remember-tool-audio.js';
import { enqueueDescriptionJobs, reconfirmSameRequest, type DescriptionJobPlan } from './remember-tool-description.js';
import { wakeWorker, withJobCommitLock, withStorageFullError } from './remember-tool-job-commit.js';
import type { CopyCommit } from '../attachment/attachment-store-intake.js';

export interface MemoryItemContext {
  type: MemoryTypeRequest;
  ownerId: string | null;
  processId: string | null;
  sessionId: string | null;
  numTimes: number;
  sourceSessionId: string | null;
  confidenceVal: number | null;
  origin_source: string;
  startTime: number;
  project_id_param: string | undefined | null;
  last_mentioned_at_param: string | undefined | null;
  /** 호출자가 importance 를 보냈는지. 스키마 기본값 0.5 와 구분한다. 없으면 보낸 것으로 본다 */
  importanceGiven?: boolean;
  /** #1937: 첨부 덩어리 본문. content 나 record 렌더링 뒤에 붙는다 */
  attachmentBody?: string;
  /** #1937: 응답에 싣는 첨부 요약(변환 글은 싣지 않는다, spec 4.4) */
  attachmentSummaries?: ReadonlyArray<AttachmentSummary | { index: number; kind: 'audio'; sha256: string }>;
  /**
   * #1937 단계 4: 기억 행과 같은 트랜잭션에서 넣을 받아쓰기 작업. 있으면 다시 확인됨, 사실 단위 병합, 근접 중복 판정을 건너뛴다.
   * 본문이 아직 다 오지 않아 판정 근거가 못 된다(spec 19.1 규칙 1)
   */
  audioJob?: AudioJobPlan;
  /** #1937 단계 9: 같은 트랜잭션에서 넣을 그림 설명 작업. 중복 판정은 audioJob 과 같은 까닭으로 건너뛰고 같은 요청만 찾는다(spec 21.2) */
  descriptionJobs?: DescriptionJobPlan;
  /** #1937 단계 3: 같은 트랜잭션에서 제자리에 놓을 복사본. 보관을 켠 설치의 첨부 호출에만 있다. 모두 상한을 넘었으면 놓을 것이 없다 (spec 10.5) */
  copies?: CopyCommit;
}

async function assertMemoryVersionConflict(
  db: Database.Database,
  id: string,
  ownerId: string | null,
  projectId: string | null,
  expectedVersion: number,
): Promise<never> {
  const scoped = await DatabaseUtils.get(db, `
    SELECT version
    FROM memory_item
    WHERE id = ?
      AND owner_id IS ?
      AND project_id IS ?
      AND COALESCE(is_deleted, 0) = 0
  `, [id, ownerId, projectId]) as { version: number | null } | undefined;

  if (!scoped) {
    throw new ToolInputValidationError(`memory_id를 찾을 수 없습니다: ${id}`);
  }

  throw MemoryVersionConflictError.forMemory(
    id,
    expectedVersion,
    memoryItemEffectiveVersion(scoped.version),
  );
}

type ExistingMemory = ProceduralMemoryItem & { owner_id?: string | null; project_id?: string | null };

/**
 * UPDATE·INSERT 가 공유하는 22개 컬럼은 아래 SQL 세 벌에서 같은 순서다. `buildSharedColumnValues` 가 그 순서로 값을 만든다.
 */
const UPDATE_MEMORY_ITEM_SQL = `
  UPDATE memory_item SET
    content = ?, importance = ?, privacy_scope = ?, tags = ?, source = ?,
    origin_source = ?, task_goal = ?, steps = ?, reflection_notes = ?,
    workflow_name = ?, skill_name = ?, trigger_conditions = ?,
    recall_count = ?, last_accessed_at = ?,
    owner_id = ?, process_id = ?, session_id = ?,
    num_times = ?, last_mentioned_at = ?, source_session_id = ?, confidence = ?,
    work_record = ?
  WHERE id = ?
    AND owner_id IS ?
    AND project_id IS ?
    AND COALESCE(is_deleted, 0) = 0
`;

const UPDATE_MEMORY_ITEM_CAS_SQL = `
  UPDATE memory_item SET
    content = ?, importance = ?, privacy_scope = ?, tags = ?, source = ?,
    origin_source = ?, task_goal = ?, steps = ?, reflection_notes = ?,
    workflow_name = ?, skill_name = ?, trigger_conditions = ?,
    recall_count = ?, last_accessed_at = ?,
    owner_id = ?, process_id = ?, session_id = ?,
    num_times = ?, last_mentioned_at = ?, source_session_id = ?, confidence = ?,
    work_record = ?,
    version = ?
  WHERE id = ?
    AND owner_id IS ?
    AND project_id IS ?
    AND COALESCE(is_deleted, 0) = 0
    AND COALESCE(version, 1) = ?
`;

const INSERT_MEMORY_ITEM_SQL = `
  INSERT INTO memory_item (
    content, importance, privacy_scope, tags, source,
    origin_source, task_goal, steps, reflection_notes,
    workflow_name, skill_name, trigger_conditions,
    recall_count, last_accessed_at,
    owner_id, process_id, session_id,
    num_times, last_mentioned_at, source_session_id, confidence, work_record,
    id, type, created_at, version, version_series_id, project_id
  )
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`;

/** 기존 행을 그 자리에서 고치는 갱신인가 (versioned 는 새 행을 만든다) */
function isInPlaceUpdate(
  existingMemory: ProceduralMemoryItem | null,
  updateMode: RememberParams['update_mode'],
): boolean {
  return !!existingMemory && (updateMode === 'replace' || updateMode === 'incremental');
}

/** incremental 갱신이면 기존 steps 배열 뒤에 새 steps 를 잇는다. 병합 실패 시 새 steps 를 쓴다 */
function mergeSteps(
  steps: string | undefined,
  previous: ProceduralMemoryItem | null,
  updateMode: RememberParams['update_mode'],
  host: RememberToolHost,
): string | null {
  if (!steps) return null;
  if (updateMode !== 'incremental' || !previous?.steps) return steps;
  try {
    const existingSteps = JSON.parse(previous.steps);
    const newSteps = JSON.parse(steps);
    return Array.isArray(existingSteps) && Array.isArray(newSteps)
      ? JSON.stringify([...existingSteps, ...newSteps])
      : steps;
  } catch (error) {
    host.logWarning('steps 병합 실패, 새 steps 사용', {
      error: error instanceof Error ? error.message : String(error)
    });
    return steps;
  }
}

/**
 * 공유 22개 컬럼 값을 SQL 상수의 컬럼 순서대로 만든다.
 * `previous` 는 그 자리에서 고칠 기존 행이다 (새 행이면 null).
 */
function buildSharedColumnValues(
  params: RememberParams,
  ctx: MemoryItemContext,
  previous: ProceduralMemoryItem | null,
  finalReflectionNotes: string | null,
  createdAt: string,
  host: RememberToolHost,
): unknown[] {
  const recallCount = previous?.recall_count !== undefined ? previous.recall_count + 1 : 1;
  const lastAccessedAt = previous?.last_accessed_at
    ? new Date(previous.last_accessed_at).toISOString()
    : null;
  const lastMentionedAt = ctx.last_mentioned_at_param ?? (previous ? new Date().toISOString() : createdAt);

  return [
    params.content, params.importance, params.privacy_scope,
    params.tags ? JSON.stringify(params.tags) : null, params.source || null,
    ctx.origin_source, params.task_goal || null,
    mergeSteps(params.steps, previous, params.update_mode, host), finalReflectionNotes,
    params.workflow_name || null, params.skill_name || null, params.trigger_conditions || null,
    recallCount, lastAccessedAt,
    ctx.ownerId, ctx.processId, ctx.sessionId,
    ctx.numTimes, lastMentionedAt, ctx.sourceSessionId, ctx.confidenceVal,
    params.record ? JSON.stringify(params.record) : null,
  ];
}

async function updateMemoryItemRow(
  db: Database.Database,
  id: string,
  sharedValues: unknown[],
  ownerId: string | null,
  projectId: string | null,
  expectedVersion: number | undefined,
): Promise<void> {
  if (expectedVersion === undefined) {
    const result = await DatabaseUtils.run(db, UPDATE_MEMORY_ITEM_SQL, [...sharedValues, id, ownerId, projectId]);
    if (result.changes === 0) {
      throw new ToolInputValidationError(`memory_id를 찾을 수 없습니다: ${id}`);
    }
    return;
  }
  const result = await DatabaseUtils.run(db, UPDATE_MEMORY_ITEM_CAS_SQL, [
    ...sharedValues, expectedVersion + 1,
    id, ownerId, projectId, expectedVersion,
  ]);
  if (result.changes === 0) {
    await assertMemoryVersionConflict(db, id, ownerId, projectId, expectedVersion);
  }
}

/** procedural 새 행의 version·version_series_id. versioned 갱신이면 대상 시리즈를 잇는다 */
function resolveProceduralVersion(
  db: Database.Database,
  id: string,
  type: MemoryTypeRequest,
  existingMemory: ProceduralMemoryItem | null,
  updateMode: RememberParams['update_mode'],
): { version: number | null; seriesId: string | null } {
  if (type !== 'procedural') return { version: null, seriesId: null };
  if (existingMemory && updateMode === 'versioned') {
    const seriesId = existingMemory.version_series_id ?? existingMemory.id;
    return { version: getNextVersionNumber(db, seriesId), seriesId };
  }
  return { version: 1, seriesId: id };
}

async function insertVersionOfLink(
  db: Database.Database,
  id: string,
  targetId: string,
  host: RememberToolHost,
): Promise<void> {
  try {
    await DatabaseUtils.run(db, `
      INSERT INTO memory_link (source_id, target_id, relation_type)
      VALUES (?, ?, ?)
    `, [id, targetId, toDbRelationType('VERSION_OF')]);
  } catch (error) {
    host.logWarning('버전 관계 추가 실패', {
      source_id: id,
      target_id: targetId,
      error: error instanceof Error ? error.message : String(error)
    });
  }
}

async function insertMemoryItemRow(
  db: Database.Database,
  id: string,
  sharedValues: unknown[],
  ctx: MemoryItemContext,
  createdAt: string,
  existingMemory: ProceduralMemoryItem | null,
  updateMode: RememberParams['update_mode'],
  host: RememberToolHost,
): Promise<void> {
  const procedural = resolveProceduralVersion(db, id, ctx.type, existingMemory, updateMode);
  await DatabaseUtils.run(db, INSERT_MEMORY_ITEM_SQL, [
    ...sharedValues,
    id, ctx.type, createdAt, procedural.version, procedural.seriesId, ctx.project_id_param ?? null,
  ]);
  if (updateMode === 'versioned' && existingMemory) {
    await insertVersionOfLink(db, id, existingMemory.id, host);
  }
}

async function persistMemoryItem(
  db: Database.Database,
  id: string,
  params: RememberParams,
  ctx: MemoryItemContext,
  existingMemory: ProceduralMemoryItem | null,
  finalReflectionNotes: string | null,
  host: RememberToolHost,
  mergeHistory: MergeHistoryInput | null = null,
  /** 트랜잭션 안에서 행을 넣기 전에 부른다. 결과가 있으면 새 행을 만들지 않는다 */
  reconfirm?: () => MemoryReconfirmResult | null,
): Promise<{ casVersion?: number; reconfirmed?: MemoryReconfirmResult }> {
  const { update_mode, expected_version } = params;
  const isUpdate = isInPlaceUpdate(existingMemory, update_mode);
  const previous = isUpdate ? existingMemory : null;
  let reconfirmed: MemoryReconfirmResult | null = null;

  try {
    await DatabaseUtils.runTransaction(db, async () => {
      reconfirmed = reconfirm?.() ?? null;
      if (reconfirmed) return;
      const createdAt = new Date().toISOString();
      // 제자리 갱신이 origin_source 를 덮어도 옛 첨부 기록은 남긴다. 대체 자동 적용 제외가 풀리지 않게 (#1937 spec 4.2)
      const replacedId = isUpdate ? id : update_mode === 'versioned' ? existingMemory?.id : undefined;
      const merged_origin = isUpdate
        ? mergeOriginAttachments((db.prepare('SELECT origin_source FROM memory_item WHERE id = ?').get(id) as { origin_source?: string | null } | undefined)?.origin_source, ctx.origin_source)
        : ctx.origin_source;
      const origin_source = replacedId === undefined ? merged_origin : inheritAttachmentSources(db, replacedId, merged_origin);
      const sharedValues = buildSharedColumnValues(params, { ...ctx, origin_source }, previous, finalReflectionNotes, createdAt, host);
      if (isUpdate) {
        if (mergeHistory) insertMergeHistory(db, mergeHistory);
        await updateMemoryItemRow(db, id, sharedValues, ctx.ownerId, ctx.project_id_param ?? null, expected_version);
      } else {
        await insertMemoryItemRow(db, id, sharedValues, ctx, createdAt, existingMemory, update_mode, host);
        if (ctx.audioJob) enqueueAudioJob(db, id, ctx.audioJob, createdAt);
        if (ctx.descriptionJobs) enqueueDescriptionJobs(db, id, ctx.descriptionJobs, createdAt);
      }
      ctx.copies?.place(id, createdAt);
    });
  } catch (error) {
    if ((error as { code?: string }).code === 'SQLITE_BUSY') {
      try { await DatabaseUtils.checkpointWAL(db); } catch { /* ignore */ }
    }
    throw error;
  }

  if (reconfirmed) return { reconfirmed };
  return isUpdate && expected_version !== undefined ? { casVersion: expected_version + 1 } : {};
}

// working 은 만료가 created_at 기준이라, 새 행 대신 옛 행을 다시 확인하면 다시 저장해도 수명이 늘지 않는다
const RECONFIRM_TYPES: ReadonlySet<string> = new Set(['episodic', 'semantic']);

/**
 * 명시한 대상이 없고 같은 범위에 본문이 완전히 같은 살아 있는 기억이 있으면 새 행 대신 그 기억을 다시 확인됨으로 갱신한다 (#1938).
 * procedural 은 판(version series) 의미가, working 은 만료 시각 의미가 있어 제외한다. 갱신했으면 결과를, 아니면 null 을 돌려준다.
 */
function reconfirmIfSameContent(
  db: Database.Database,
  draft: WriteDraft,
  ctx: MemoryItemContext,
): MemoryReconfirmResult | null {
  if (draft.explicitTarget || !RECONFIRM_TYPES.has(ctx.type)) return null;
  const { scope, incoming } = reconfirmArgs(draft, ctx);
  return reconfirmSameContentMemory(db, scope, draft.params.content!, incoming);
}

/** 같은 본문의 기억을 다시 확인됨으로 바꾸고, 첨부가 있으면 새 경로와 복사본을 그 기억에 잇는다 */
function confirmSameContent(db: Database.Database, draft: WriteDraft, ctx: MemoryItemContext): MemoryReconfirmResult | null {
  const hit = reconfirmIfSameContent(db, draft, ctx);
  if (hit && ctx.attachmentSummaries) {
    // 본문에 경로가 없어 다른 자리로 옮긴 같은 파일도 다시 확인됨이 된다. 새 경로를 옛 기록에 더한다 (#1937 spec 4.2)
    const old = (db.prepare('SELECT origin_source FROM memory_item WHERE id = ?').get(hit.memoryId) as { origin_source?: string | null } | undefined)?.origin_source;
    db.prepare('UPDATE memory_item SET origin_source = ? WHERE id = ?').run(mergeOriginAttachments(ctx.origin_source, old ?? ctx.origin_source), hit.memoryId);
  }
  if (hit) ctx.copies?.place(hit.memoryId, new Date().toISOString());
  return hit;
}

/**
 * 쓰는 트랜잭션 안에서 같은 요청을 찾는 법. 그림 설명 작업이 든 호출은 설명을 뺀 꼴로 견준다(spec 21.2).
 * 복사본을 두는 호출은 커밋을 기다리는 사이 앞 호출이 같은 기억을 만들었는지 다시 본다(spec 10.5). 소리가 든 요청은 같은 소리 찾기가 맡는다
 */
function sameRequestFinder(db: Database.Database, draft: WriteDraft, ctx: MemoryItemContext): (() => MemoryReconfirmResult | null) | undefined {
  const { descriptionJobs } = ctx;
  if (ctx.audioJob || !RECONFIRM_TYPES.has(ctx.type)) return undefined;
  if (!descriptionJobs) return ctx.copies ? () => confirmSameContent(db, draft, ctx) : undefined;
  return () => {
    const { scope, incoming } = reconfirmArgs(draft, ctx);
    const hit = reconfirmSameRequest(db, scope, draft.params.content!, ctx.origin_source, descriptionJobs, incoming);
    if (hit) ctx.copies?.place(hit.memoryId, new Date().toISOString());
    return hit;
  };
}

function reconfirmArgs(draft: WriteDraft, ctx: MemoryItemContext): { scope: MemoryReconfirmScope; incoming: MemoryReconfirmIncoming } {
  return {
    scope: { type: ctx.type, ownerId: ctx.ownerId, projectId: draft.projectId, privacyScope: draft.params.privacy_scope },
    incoming: {
      tags: draft.params.tags,
      numTimes: ctx.numTimes,
      importance: draft.importanceGiven ? draft.params.importance : undefined,
      mentionedAt: ctx.last_mentioned_at_param ?? new Date().toISOString(),
    },
  };
}

function shouldSkipNearDupSearch(
  type: MemoryTypeRequest,
  update_mode: RememberParams['update_mode'],
  existingProceduralHit: boolean,
  explicitTarget: boolean,
): boolean {
  return mementoConfig.rememberDedupMode === 'off'
    || explicitTarget
    || (type === 'procedural' && !!update_mode && existingProceduralHit);
}

/** 쓰기 한 건이 단계를 거치며 채우는 상태: 갱신 대상·병합된 입력·near-duplicate 결과 */
interface WriteDraft {
  params: RememberParams;
  numTimes: number;
  projectId: string | null;
  existingMemory: ExistingMemory | null;
  /** 그 자리에서 고칠 행 id. null 이면 새 행을 만든다 */
  existingMemoryId: string | null;
  explicitTarget: boolean;
  proceduralHit: boolean;
  nearDupCandidates: NearDuplicateCandidate[];
  nearDupTruncated: boolean;
  nearDupContents: Map<string, string>;
  /** 사실 단위 판정을 통과한 첫 후보. 없으면 null */
  mergeTarget: MergeTarget | null;
  /** 병합 대상이 없을 때도 남기는 첫 후보의 판정값 (telemetry) */
  mergeJudged: MergeJudgement | null;
  /** 병합으로 덮어쓰는 옛 본문. 같은 트랜잭션에서 이력 표에 남긴다 */
  mergeHistory: MergeHistoryInput | null;
  nearDupPreviews: Map<string, string>;
  nearDupMerged: boolean;
  importanceGiven: boolean;
  queryVector: NearDuplicateSearchResult['queryVector'];
}

/** memory_id 로 지정한 갱신 대상을 검증해 draft 에 싣는다 (#1000) */
async function applyExplicitTarget(
  db: Database.Database,
  draft: WriteDraft,
  memoryId: string,
  ctx: MemoryItemContext,
  host: RememberToolHost,
  scope: CallerMemoryScope,
): Promise<void> {
  const { update_mode } = draft.params;
  if (!update_mode) {
    throw new ToolInputValidationError(
      'memory_id는 update_mode(replace|incremental|versioned)와 함께 사용해야 합니다',
    );
  }

  // 호출 범위 밖 기억은 없는 기억과 같은 답을 받는다. type 비교도 범위 안에서만 한다
  const loaded = await loadMemoryItemById(db, memoryId, host, scope);
  if (!loaded) {
    throw new ToolInputValidationError(`memory_id를 찾을 수 없습니다: ${memoryId}`);
  }
  const ownerDiffers = String(loaded.owner_id ?? '') !== String(ctx.ownerId ?? '');
  // project 에만 묶인 토큰은 owner 가 없다. 다른 owner 의 행은 갱신하지 않고, type 을 보기 전에 없는 기억과 같은 답을 준다
  if (ownerDiffers && projectWriteBinding(scope.project_id) && scope.owner_id === undefined) {
    throw new ToolInputValidationError(`memory_id를 찾을 수 없습니다: ${memoryId}`);
  }
  if (loaded.type !== ctx.type) {
    throw new ToolInputValidationError(
      `memory_id의 type(${loaded.type})이 요청 type(${ctx.type})과 다릅니다`,
    );
  }
  if (ownerDiffers) {
    throw new ToolInputValidationError(`memory_id에 접근할 수 없습니다: ${memoryId}`);
  }
  // project_id 를 명시하지 않은 갱신은 대상의 project_id 를 잇는다 (#1281). 접근 경계는 위 owner 검증이다.
  if (ctx.project_id_param === undefined) {
    draft.projectId = loaded.project_id ?? null;
  } else if (String(loaded.project_id ?? '') !== String(draft.projectId ?? '')) {
    throw new ToolInputValidationError(
      `memory_id의 project_id가 요청과 다릅니다: ${memoryId}`,
    );
  }

  draft.existingMemory = loaded;
  draft.explicitTarget = true;
  if (isInPlaceUpdate(loaded, update_mode)) {
    draft.existingMemoryId = loaded.id;
  }
}

/** 갱신 대상을 정한다: memory_id 명시 대상, 아니면 procedural 의 workflow_name·skill_name 조회 */
async function resolveWriteTarget(
  db: Database.Database,
  params: RememberParams,
  ctx: MemoryItemContext,
  host: RememberToolHost,
  scope: CallerMemoryScope,
): Promise<WriteDraft> {
  const draft: WriteDraft = {
    params,
    numTimes: ctx.numTimes,
    projectId: ctx.project_id_param ?? null,
    existingMemory: null,
    existingMemoryId: null,
    explicitTarget: false,
    proceduralHit: false,
    nearDupCandidates: [],
    nearDupTruncated: false,
    nearDupContents: new Map(),
    mergeTarget: null,
    mergeJudged: null,
    mergeHistory: null,
    nearDupPreviews: new Map(),
    nearDupMerged: false,
    importanceGiven: ctx.importanceGiven !== false,
    queryVector: undefined,
  };

  if (params.memory_id) {
    await applyExplicitTarget(db, draft, params.memory_id, ctx, host, scope);
  } else if (ctx.type === 'procedural' && params.update_mode) {
    draft.existingMemory = await findExistingProceduralMemory(
      db, params.workflow_name, params.skill_name, ctx.ownerId, draft.projectId, host,
    );
    if (isInPlaceUpdate(draft.existingMemory, params.update_mode)) {
      draft.existingMemoryId = draft.existingMemory!.id;
      draft.proceduralHit = true;
    }
  }
  return draft;
}

/** 대상이 없는 incremental 저장이면 사실 단위 판정을 통과한 첫 near-duplicate 에 자동 병합한다 (#1923) */
async function applyNearDupAutoMerge(
  db: Database.Database,
  draft: WriteDraft,
  type: MemoryTypeRequest,
  host: RememberToolHost,
): Promise<void> {
  const target = draft.mergeTarget;
  if (
    draft.existingMemoryId
    || draft.params.update_mode !== 'incremental'
    || !target
    || !isNearDupMergeType(type)
    || !canRecordMergeHistory(db)
  ) {
    return;
  }
  const loaded = await loadMemoryItemById(db, target.candidate.id, host);
  if (!loaded) return;
  // 후보 본문은 검색 때 읽은 값이다. 그 뒤 다른 쓰기가 끼었을 수 있어, 덮을 글로 다시 판정한다
  const judged = createMergeJudge(draft.params.content!, {
    factFloor: mementoConfig.rememberMergeFactFloor,
    wordFloor: mementoConfig.rememberMergeWordFloor,
  })(loaded.content);
  draft.mergeJudged = judged;
  if (!judged.accept) {
    draft.mergeTarget = null;
    return;
  }
  const merged = applyNearDupMergeInputs(draft.params, draft.numTimes, loaded, type, draft.importanceGiven);
  draft.params = { ...merged.params, update_mode: 'incremental' };
  draft.numTimes = merged.numTimes;
  draft.existingMemory = merged.existing;
  draft.existingMemoryId = target.candidate.id;
  draft.nearDupMerged = true;
  draft.mergeHistory = {
    memoryId: loaded.id,
    replacedByContent: draft.params.content!,
    factContainment: judged.factContainment,
    wordContainment: judged.wordContainment,
  };
}

/** near-duplicate 검색 후 병합 입력을 draft 에 반영한다 */
async function resolveNearDuplicates(
  db: Database.Database,
  draft: WriteDraft,
  ctx: MemoryItemContext,
  context: ToolContext,
  host: RememberToolHost,
): Promise<void> {
  const { type, ownerId } = ctx;
  if (!shouldSkipNearDupSearch(type, draft.params.update_mode, draft.proceduralHit, draft.explicitTarget)) {
    const nearDupResult = await findNearDuplicateCandidates(
      db,
      draft.params.content!,
      { type, ownerId, projectId: draft.projectId },
      mementoConfig.rememberDedupThreshold,
      context,
      host,
    );
    draft.nearDupCandidates = nearDupResult.candidates;
    draft.nearDupTruncated = nearDupResult.truncated;
    draft.nearDupContents = nearDupResult.contents;
    draft.queryVector = nearDupResult.queryVector;
    draft.nearDupPreviews = buildRelatedPreviews(nearDupResult.candidates, nearDupResult.contents, context);
    if (isNearDupMergeType(type) && nearDupResult.candidates.length > 0) {
      // 받아쓰거나 그림을 설명하는 중인 기억에 병합하면 그 사이 본문과 첨부 기록이 바뀐다(#1937 spec 19.1 규칙 1, 21.2)
      const ids = nearDupResult.candidates.map((c) => c.id);
      const transcribing = transcribingMemoryIds(db, ids);
      const describing = describingMemoryIds(db, ids);
      const mergeable = nearDupResult.candidates.filter((c) => !transcribing.has(c.id) && !describing.has(c.id));
      const selected = selectMergeTarget(mergeable, nearDupResult.contents, draft.params.content!, {
        factFloor: mementoConfig.rememberMergeFactFloor,
        wordFloor: mementoConfig.rememberMergeWordFloor,
      });
      // 이력을 남길 수 없는 DB(마이그레이션 전)에서는 병합이 안 되므로 대상도 힌트도 없다
      draft.mergeTarget = canRecordMergeHistory(db) ? selected.target : null;
      draft.mergeJudged = selected.judged;
    }
  }

  await applyNearDupAutoMerge(db, draft, type, host);

  if (draft.explicitTarget && draft.params.update_mode === 'incremental' && draft.existingMemory && isNearDupMergeType(type)) {
    const merged = applyNearDupMergeInputs(draft.params, draft.numTimes, draft.existingMemory, type, draft.importanceGiven);
    draft.params = merged.params;
    draft.numTimes = merged.numTimes;
    draft.existingMemory = merged.existing;
  }
}

function buildResultSimilarityWarning(draft: WriteDraft): SimilarityWarning | undefined {
  const options = {
    mergeTargetId: draft.mergeTarget?.candidate.id ?? null,
    truncated: draft.nearDupTruncated,
  };
  if (draft.nearDupMerged) {
    return buildSimilarityWarningFromCandidates(draft.nearDupCandidates, 'merged', options);
  }
  if (mementoConfig.rememberDedupMode === 'warn' && draft.nearDupCandidates.length > 0) {
    return buildSimilarityWarningFromCandidates(draft.nearDupCandidates, 'warned', options);
  }
  return undefined;
}

function sha256Utf8(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function recordInPlaceUpdateEvent(
  context: ToolContext,
  draft: WriteDraft,
  id: string,
): void {
  const previous = draft.existingMemory;
  const updateMode = draft.params.update_mode;
  const nextContent = draft.params.content;
  if (!isInPlaceUpdate(previous, updateMode) || !previous || nextContent == null) return;

  const beforeContentSha256 = sha256Utf8(previous.content);
  const afterContentSha256 = sha256Utf8(nextContent);
  if (beforeContentSha256 === afterContentSha256) return;

  try {
    context.services.telemetryService?.record({
      eventType: 'memory.write.inplace_updated',
      outcome: 'success',
      extraData: {
        memory_id: id,
        update_mode: updateMode,
        before_content_sha256: beforeContentSha256,
        after_content_sha256: afterContentSha256,
      },
    });
  } catch {
    // record() 가 동기로 던져도 커밋된 갱신 결과는 유지한다. insert 실패는 TelemetryService 가 삼킨다.
  }
}

function recordWriteCompleted(
  context: ToolContext,
  ctx: MemoryItemContext,
  id: string,
  contentHash: string,
  draft: WriteDraft,
  reconfirmed = false,
): void {
  const since24h = new Date(Date.now() - 86_400_000).toISOString();
  const isDuplicate =
    context.services.telemetryService?.hasPriorWriteWithContentHash(ctx.ownerId, contentHash, since24h) ?? false;
  context.services.telemetryService?.record({
    eventType: 'memory.write.completed',
    outcome: 'success',
    latencyMs: Date.now() - ctx.startTime,
    extraData: {
      memory_type: ctx.type,
      memory_id: id,
      content_hash: contentHash,
      is_duplicate: isDuplicate,
      dedup_mode: mementoConfig.rememberDedupMode,
      dedup_action: reconfirmed
        ? 'reconfirmed'
        : draft.nearDupMerged ? 'merged' : (draft.nearDupCandidates.length > 0 ? 'warned' : undefined),
      update_mode: draft.params.update_mode ?? null,
      ...(draft.mergeJudged
        ? {
            merge_judge: {
              accepted: draft.mergeTarget !== null,
              merged: draft.nearDupMerged,
              fact_containment: Math.round(draft.mergeJudged.factContainment * 1000) / 1000,
              word_containment: Math.round(draft.mergeJudged.wordContainment * 1000) / 1000,
              swapped_binding: draft.mergeJudged.swappedBinding,
            },
          }
        : {}),
    }
  });
}

type PersistResult = Awaited<ReturnType<typeof persistMemoryItem>>;

/** 첨부 작업이나 놓을 복사본이 있으면 커밋 잠금 안에서 쓰고 그 일꾼을 깨운다. 없으면 바로 쓴다 */
async function storeWithJobs(
  db: Database.Database,
  ctx: MemoryItemContext,
  context: ToolContext,
  persist: () => Promise<PersistResult>,
): Promise<PersistResult | { sameAudio: Record<string, unknown> }> {
  const { attachmentTranscription, attachmentDescription } = context.services;
  let stored: PersistResult;
  if (ctx.audioJob) {
    const outcome = await persistAudioMemory(db, ctx.audioJob, persist, attachmentTranscription);
    if ('sameAudio' in outcome) return outcome;
    ({ stored } = outcome);
  } else {
    stored = ctx.descriptionJobs || ctx.copies ? await withJobCommitLock(db, persist) : await persist();
  }
  if (ctx.descriptionJobs && !stored.reconfirmed) wakeWorker(attachmentDescription);
  return stored;
}

/** 첨부가 없는 새 episodic 기록에만 묻는다 (MEMENTO_MEMORY_LINK=record) */
function linkQuestionField(
  id: string,
  draft: WriteDraft,
  ctx: MemoryItemContext,
  context: ToolContext,
  host: RememberToolHost,
): { link_question?: LinkQuestion } {
  if (mementoConfig.memoryLink !== 'record' || ctx.type !== 'episodic') return {};
  if (draft.existingMemoryId || draft.nearDupMerged) return {};
  if (ctx.audioJob || ctx.descriptionJobs || ctx.attachmentSummaries || ctx.attachmentBody) return {};
  const link_question = askMemoryLink(context, { memoryId: id, ownerId: ctx.ownerId, queryVector: draft.queryVector }, host);
  return link_question ? { link_question } : {};
}

export async function handleMemoryItem(
  params: RememberParams,
  context: ToolContext,
  ctx: MemoryItemContext,
  host: RememberToolHost
): Promise<ToolResult> {
  const stored = resolveStoredContent(params.content, params.record);
  params = {
    ...params,
    content: [stored, ctx.attachmentBody].filter(Boolean).join('\n\n'),
  };
  const attachmentsResult = ctx.attachmentSummaries ? { attachments: ctx.attachmentSummaries } : {};
  const { type } = ctx;
  const { content, task_goal, reflection_notes, importance } = params;

  if (!content) {
    throw new ToolInputValidationError("type이 'core' 또는 'vault'가 아닐 때는 content가 필수입니다");
  }

  const contentHash = createHash('sha256').update(content).digest('hex').slice(0, 16);
  context.services.telemetryService?.record({
    eventType: 'memory.write.requested',
    outcome: 'success',
    extraData: { memory_type: type, content_hash: contentHash }
  });

  if (!isMemoryItemType(type)) {
    throw new ToolInputValidationError(`Invalid memory type: ${type}`);
  }

  const db = context.db;
  const draft = await resolveWriteTarget(db, params, ctx, host, callerMemoryScope(context));
  // 이전 reflection_notes 는 이 기억을 쓸 owner, project 에서만 읽는다
  const finalReflectionNotes = type === 'procedural' && reflection_notes != null
    ? await prepareReflectionNotes(db, reflection_notes, task_goal, { ownerId: ctx.ownerId, projectId: draft.projectId }, host)
    : null;

  const hasJobs = !!(ctx.audioJob || ctx.descriptionJobs);
  const reconfirmedResult = (hit: MemoryReconfirmResult, summaries: NonNullable<MemoryItemContext['attachmentSummaries']> | null): ToolResult => {
    const attachments = summaries && ctx.copies ? withStoredSources(summaries, ctx.copies.sourcesOf(hit.memoryId)) : summaries;
    recordWriteCompleted(context, ctx, hit.memoryId, contentHash, draft, true);
    return host.createSuccessResult({
      memory_id: hit.memoryId,
      type,
      reconfirmed: { memory_id: hit.memoryId, num_times: hit.numTimes, last_mentioned_at: hit.lastMentionedAt },
      ...(attachments ? { attachments } : {}),
      message: `같은 내용의 기억이 이미 있어 다시 확인됨으로 기록했습니다: ${hit.memoryId}`,
    });
  };
  const confirm = () => confirmSameContent(db, draft, ctx);
  const reconfirmed = hasJobs ? null
    : ctx.copies ? await withStorageFullError(() => withJobCommitLock(db, () => DatabaseUtils.runTransaction(db, confirm)))
    : confirm();
  if (reconfirmed) return reconfirmedResult(reconfirmed, ctx.attachmentSummaries ?? null);

  if (!hasJobs) await resolveNearDuplicates(db, draft, ctx, context, host);

  if (!draft.existingMemoryId && mementoConfig.rememberDedupMode === 'strict' && draft.nearDupCandidates.length > 0) {
    const similarity_warning = buildSimilarityWarningFromCandidates(draft.nearDupCandidates, 'rejected', {
      mergeTargetId: draft.mergeTarget?.candidate.id ?? null,
      truncated: draft.nearDupTruncated,
    });
    return host.createErrorResult(
      'NEAR_DUPLICATE',
      '유사한 기억이 이미 존재하여 저장이 거절되었습니다. update_mode=incremental 은 후보의 content 를 덮어쓰니 전체 본문을 보내세요.',
      { similarity_warning },
    );
  }

  const id = draft.existingMemoryId || `mem_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

  const persist = () => persistMemoryItem(
    db,
    id,
    draft.params,
    { ...ctx, project_id_param: draft.projectId, numTimes: draft.numTimes },
    draft.existingMemory,
    finalReflectionNotes,
    host,
    draft.mergeHistory,
    sameRequestFinder(db, draft, ctx),
  );
  const store = () => storeWithJobs(db, ctx, context, persist);
  const outcome = await (ctx.copies ? withStorageFullError(store) : store());
  if ('sameAudio' in outcome) return host.createSuccessResult(outcome.sameAudio);
  if (outcome.reconfirmed) {
    // 새 작업을 만들지 않았다. 그 기억의 설명 상태는 recall 이 보여 준다
    return reconfirmedResult(outcome.reconfirmed, ctx.attachmentSummaries?.map((s) => ({ ...s, described: undefined })) ?? null);
  }
  const { casVersion } = outcome;

  recordInPlaceUpdateEvent(context, draft, id);

  launchBackgroundAugmentation(
    {
      dbRef: db,
      savedMemoryId: id,
      savedMemoryType: type,
      content,
      importance: importance ?? 0.5,
    },
    context,
    host
  );

  recordWriteCompleted(context, ctx, id, contentHash, draft);
  const similarity_warning = buildResultSimilarityWarning(draft);
  const related_memories = buildRelatedMemories(draft.nearDupCandidates, draft.nearDupPreviews, {
    type,
    excludeId: draft.existingMemoryId,
    max: relatedMemoriesLimit(context, mementoConfig.rememberRelatedMax),
    note: RELATED_MEMORIES_NOTE,
  });

  return host.createSuccessResult({
    memory_id: id,
    type: type,
    ...(draft.existingMemoryId ? { updated: true } : {}),
    ...(casVersion !== undefined ? { version: casVersion } : {}),
    message: draft.existingMemoryId
      ? `기억이 갱신되었습니다: ${id}`
      : `기억이 저장되었습니다: ${id}`,
    embedding_pending: true,
    ...attachmentsResult,
    ...(similarity_warning ? { similarity_warning } : {}),
    ...(related_memories
      ? { related_memories: { ...related_memories, items: await withAttachmentLocations(context, related_memories.items, (item) => item.memory_id) } }
      : {}),
    ...linkQuestionField(id, draft, ctx, context, host),
  });
}
