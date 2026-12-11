/**
 * Procedural Memory 유사도·병합 전략
 * 기존 procedural memory와의 유사도 계산 및 병합 결정
 */

import Database from 'better-sqlite3';
import { DatabaseUtils } from '../../../shared/utils/database.js';
import { logger } from '../../../shared/utils/logger.js';
import { PIIMasker } from '../../../shared/utils/pii-masker.js';
import type { ExtractedProceduralMemory } from './procedural-memory-extractor.types.js';
import { toNfc, toNfcJson, toNfd } from '../../../shared/utils/unicode-nfc.js';

/**
 * 유사도 기반 병합 결과
 */
interface SimilarityMergeResult {
  shouldMerge: boolean;
  similarity: number;
  existingMemoryId?: string;
  updateMode: 'replace' | 'incremental' | 'versioned';
}

const SIMILARITY_THRESHOLD = 0.7;
const HIGH_SIMILARITY_THRESHOLD = 0.9;

/** 병합 후보 기존 메모리 행 (검색 쿼리 결과) */
interface ExistingMemoryRow {
  id: string;
  workflow_name: string | null;
  skill_name: string | null;
  task_goal: string | null;
  steps: string | null;
}

/** 병합 후보의 범위. 사건을 낸 호출의 owner 와 project */
export interface ProceduralMergeScope {
  ownerId: string | null;
  projectId: string | null;
}

/**
 * 병합 후보는 같은 owner, project 의 살아 있는 절차 기억 가운데 reflexion 이 만든 행만이다.
 * 사람이 저장한 절차 기억은 실패에서 추정한 값으로 고치지 않는다.
 */
const EXISTING_MEMORY_SELECT = `
  SELECT id, workflow_name, skill_name, task_goal, steps
  FROM memory_item
  WHERE type = 'procedural' AND source = 'reflexion'
    AND owner_id IS ? AND project_id IS ? AND COALESCE(is_deleted, 0) = 0
`.trim();

function scopeParams(scope: ProceduralMergeScope): (string | null)[] {
  return [scope.ownerId, scope.projectId];
}

/** 완전 일치 쿼리 조건·파라미터 구성 */
function buildExactMatchQuery(extracted: ExtractedProceduralMemory): { conditions: string[]; params: (string | number)[] } {
  const conditions: string[] = [];
  const params: (string | number)[] = [];
  // workflow_name, skill_name 은 받은 그대로 저장된다. 추출값(NFC 본문에서 나옴)과 NFD 로 저장된 값도 맞도록 두 꼴로 찾는다 (#2026)
  if (extracted.workflow_name) {
    conditions.push('workflow_name IN (?, ?)');
    params.push(toNfc(extracted.workflow_name), toNfd(extracted.workflow_name));
  }
  if (extracted.skill_name) {
    conditions.push('skill_name IN (?, ?)');
    params.push(toNfc(extracted.skill_name), toNfd(extracted.skill_name));
  }
  return { conditions, params };
}

/** LIKE fallback 검색 (AND 조건) */
function runFallbackSearchAnd(
  db: Database.Database,
  extracted: ExtractedProceduralMemory,
  scope: ProceduralMergeScope
): ExistingMemoryRow[] {
  const fallbackConditions: string[] = [];
  const fallbackParams: (string | number)[] = [];
  if (extracted.workflow_name) {
    fallbackConditions.push('(LOWER(workflow_name) LIKE LOWER(?) OR LOWER(workflow_name) LIKE LOWER(?))');
    fallbackParams.push(`%${toNfc(extracted.workflow_name)}%`, `%${toNfd(extracted.workflow_name)}%`);
  }
  if (extracted.skill_name) {
    fallbackConditions.push('(LOWER(skill_name) LIKE LOWER(?) OR LOWER(skill_name) LIKE LOWER(?))');
    fallbackParams.push(`%${toNfc(extracted.skill_name)}%`, `%${toNfd(extracted.skill_name)}%`);
  }
  if (fallbackConditions.length === 0) return [];
  const query = `${EXISTING_MEMORY_SELECT}
    AND ${fallbackConditions.join(' AND ')}
    ORDER BY created_at DESC
    LIMIT 20`;
  return DatabaseUtils.all(db, query, [...scopeParams(scope), ...fallbackParams]) as ExistingMemoryRow[];
}

/** LIKE fallback 검색 (OR 조건) */
function runFallbackSearchOr(
  db: Database.Database,
  extracted: ExtractedProceduralMemory,
  scope: ProceduralMergeScope
): ExistingMemoryRow[] {
  const fallbackConditions: string[] = [];
  const fallbackParams: (string | number)[] = [];
  if (extracted.workflow_name) {
    fallbackConditions.push('(LOWER(workflow_name) LIKE LOWER(?) OR LOWER(workflow_name) LIKE LOWER(?))');
    fallbackParams.push(`%${toNfc(extracted.workflow_name)}%`, `%${toNfd(extracted.workflow_name)}%`);
  }
  if (extracted.skill_name) {
    fallbackConditions.push('(LOWER(skill_name) LIKE LOWER(?) OR LOWER(skill_name) LIKE LOWER(?))');
    fallbackParams.push(`%${toNfc(extracted.skill_name)}%`, `%${toNfd(extracted.skill_name)}%`);
  }
  if (fallbackConditions.length === 0) return [];
  const query = `${EXISTING_MEMORY_SELECT}
    AND (${fallbackConditions.join(' OR ')})
    ORDER BY created_at DESC
    LIMIT 20`;
  return DatabaseUtils.all(db, query, [...scopeParams(scope), ...fallbackParams]) as ExistingMemoryRow[];
}

/**
 * 기존 procedural memory와의 유사도 계산
 *
 * 유사도 계산 전략:
 * 1. workflow_name 일치 여부
 * 2. skill_name 일치 여부
 * 3. task_goal 유사도 (문자열 유사도)
 * 4. steps 유사도 (JSON 배열 비교)
 */
export function calculateSimilarity(
  rawExtracted: ExtractedProceduralMemory,
  rawExisting: {
    workflow_name?: string | null;
    skill_name?: string | null;
    task_goal?: string | null;
    steps?: string | null;
  }
): number {
  // 두 쪽 중 하나가 NFD(받은 그대로 저장된 이름, 옛 행)여도 같은 글로 보도록 NFC 로 맞춰 비교한다 (#2026)
  const nfc = (value: string | null | undefined) => (value ? toNfc(value) : value);
  const extracted = { ...rawExtracted, workflow_name: nfc(rawExtracted.workflow_name), skill_name: nfc(rawExtracted.skill_name), task_goal: nfc(rawExtracted.task_goal) };
  const existing = { workflow_name: nfc(rawExisting.workflow_name), skill_name: nfc(rawExisting.skill_name), task_goal: nfc(rawExisting.task_goal), steps: rawExisting.steps };
  let similarity = 0;
  let weightSum = 0;

  // 1. workflow_name 일치 (가중치: 0.3)
  if (extracted.workflow_name && existing.workflow_name) {
    const weight = 0.3;
    weightSum += weight;
    if (extracted.workflow_name === existing.workflow_name) {
      similarity += weight;
    } else if (extracted.workflow_name.toLowerCase().includes(existing.workflow_name.toLowerCase()) ||
               existing.workflow_name.toLowerCase().includes(extracted.workflow_name.toLowerCase())) {
      similarity += weight * 0.7;
    }
  }

  // 2. skill_name 일치 (가중치: 0.3)
  if (extracted.skill_name && existing.skill_name) {
    const weight = 0.3;
    weightSum += weight;
    if (extracted.skill_name === existing.skill_name) {
      similarity += weight;
    } else if (extracted.skill_name.toLowerCase().includes(existing.skill_name.toLowerCase()) ||
               existing.skill_name.toLowerCase().includes(extracted.skill_name.toLowerCase())) {
      similarity += weight * 0.7;
    }
  }

  // 3. task_goal 유사도 (가중치: 0.2)
  if (extracted.task_goal && existing.task_goal) {
    const weight = 0.2;
    weightSum += weight;
    // 간단한 문자열 유사도 (공통 단어 비율)
    const extractedWords = extracted.task_goal.toLowerCase().split(/\s+/);
    const existingWords = existing.task_goal.toLowerCase().split(/\s+/);
    const commonWords = extractedWords.filter(w => existingWords.includes(w));
    const similarityRatio = commonWords.length / Math.max(extractedWords.length, existingWords.length);
    similarity += weight * similarityRatio;
  }

  // 4. steps 유사도 (가중치: 0.2)
  if (extracted.steps && existing.steps) {
    const weight = 0.2;
    weightSum += weight;
    try {
      // 파싱한 뒤 맞춘다. \uXXXX 이스케이프로 저장된 NFD 도 파싱하면 글자가 된다
      const extractedSteps = toNfcJson(JSON.parse(extracted.steps) as string[]);
      const existingSteps = toNfcJson(JSON.parse(existing.steps) as string[]);

      // 공통 steps 비율
      const commonSteps = extractedSteps.filter(s =>
        existingSteps.some(es => es.toLowerCase().includes(s.toLowerCase()) ||
                                 s.toLowerCase().includes(es.toLowerCase()))
      );
      const similarityRatio = commonSteps.length / Math.max(extractedSteps.length, existingSteps.length);
      similarity += weight * similarityRatio;
    } catch (error) {
      // JSON 파싱 실패 시 0점
    }
  }

  // 가중치 합으로 정규화
  return weightSum > 0 ? similarity / weightSum : 0;
}

/**
 * 유사도 기반 병합 결정
 *
 * 결정 전략:
 * 1. 유사도가 SIMILARITY_THRESHOLD 이상이면 병합
 * 2. 유사도가 HIGH_SIMILARITY_THRESHOLD 이상이면 replace 모드
 * 3. 그 외에는 incremental 모드
 * 4. 유사도가 임계값 미만이면 새로 생성 (versioned 모드)
 */
export async function determineMergeStrategy(
  db: Database.Database,
  extracted: ExtractedProceduralMemory,
  scope: ProceduralMergeScope
): Promise<SimilarityMergeResult> {
  try {
    const { conditions, params } = buildExactMatchQuery(extracted);
    if (conditions.length === 0) {
      return {
        shouldMerge: false,
        similarity: 0,
        updateMode: 'versioned'
      };
    }

    const conditionOperator = extracted.workflow_name && extracted.skill_name ? 'AND' : '';
    const exactQuery = `${EXISTING_MEMORY_SELECT}
      AND ${conditions.join(` ${conditionOperator} `)}
      ORDER BY created_at DESC
      LIMIT 10`;
    let existingMemories: ExistingMemoryRow[] = DatabaseUtils.all(db, exactQuery, [...scopeParams(scope), ...params]) as ExistingMemoryRow[];

    if (existingMemories.length === 0) {
      existingMemories = runFallbackSearchAnd(db, extracted, scope);
      if (existingMemories.length === 0 && (extracted.workflow_name || extracted.skill_name)) {
        existingMemories = runFallbackSearchOr(db, extracted, scope);
      }
    }

    if (existingMemories.length === 0) {
      return {
        shouldMerge: false,
        similarity: 0,
        updateMode: 'versioned'
      };
    }

    // 각 기존 메모리와 유사도 계산
    let maxSimilarity = 0;
    let bestMatch: typeof existingMemories[0] | undefined;

    for (const existing of existingMemories) {
      const similarity = calculateSimilarity(extracted, existing);
      if (similarity > maxSimilarity) {
        maxSimilarity = similarity;
        bestMatch = existing;
      }
    }

    // 병합 결정
    if (maxSimilarity >= SIMILARITY_THRESHOLD) {
      const updateMode = maxSimilarity >= HIGH_SIMILARITY_THRESHOLD ? 'replace' : 'incremental';
      return {
        shouldMerge: true,
        similarity: maxSimilarity,
        existingMemoryId: bestMatch?.id,
        updateMode
      };
    }

    return {
      shouldMerge: false,
      similarity: maxSimilarity,
      updateMode: 'versioned'
    };
  } catch (error) {
    const maskedError = error instanceof Error ? PIIMasker.maskError(error) : { message: String(error), name: 'Error' };
    logger.error('병합 전략 결정 실패', PIIMasker.maskObject({
      error: maskedError.message
    }));
    return {
      shouldMerge: false,
      similarity: 0,
      updateMode: 'versioned'
    };
  }
}
