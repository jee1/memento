/**
 * remember write-path near-duplicate policy (Issue #730)
 */

import { LOCAL_EMBEDDING_MODEL } from '../config/embedding-models.js';

type RememberDedupMode = 'warn' | 'strict' | 'off';

const DEFAULT_THRESHOLD = LOCAL_EMBEDDING_MODEL.memorySimilarity.rememberDedup;
const DEFAULT_LEXICAL_FLOOR = 0.3;
const DEFAULT_MERGE_FACT_FLOOR = 1;
const DEFAULT_MERGE_WORD_FLOOR = 1;

/**
 * @param envValue - MEMENTO_REMEMBER_DEDUP_THRESHOLD
 * @returns valid threshold in (0, 1] or the model default (LOCAL_EMBEDDING_MODEL.memorySimilarity.rememberDedup)
 */
export function parseRememberDedupThreshold(envValue: string | undefined): number {
  if (!envValue) {
    return DEFAULT_THRESHOLD;
  }

  const parsed = Number(envValue.trim());
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1) {
    process.stderr.write(
      `[CONFIG WARN] Invalid MEMENTO_REMEMBER_DEDUP_THRESHOLD value: ${envValue}. Using default '${DEFAULT_THRESHOLD}'.\n`,
    );
    return DEFAULT_THRESHOLD;
  }

  return parsed;
}

/**
 * @param envValue - MEMENTO_REMEMBER_DEDUP_MODE
 * @returns valid mode or default `warn`
 */
export function parseRememberDedupMode(envValue: string | undefined): RememberDedupMode {
  if (!envValue) {
    return 'warn';
  }

  const normalized = envValue.toLowerCase().trim();
  if (normalized === 'warn' || normalized === 'strict' || normalized === 'off') {
    return normalized;
  }

  process.stderr.write(
    `[CONFIG WARN] Invalid MEMENTO_REMEMBER_DEDUP_MODE value: ${envValue}. Using default 'warn'.\n`,
  );
  return 'warn';
}

/**
 * @param envValue - MEMENTO_REMEMBER_DEDUP_LEXICAL_FLOOR
 * @returns valid floor in [0, 1] or default 0.3 (0 = gate disabled)
 */
export function parseRememberDedupLexicalFloor(envValue: string | undefined): number {
  if (!envValue) {
    return DEFAULT_LEXICAL_FLOOR;
  }

  const parsed = Number(envValue.trim());
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    process.stderr.write(
      `[CONFIG WARN] Invalid MEMENTO_REMEMBER_DEDUP_LEXICAL_FLOOR value: ${envValue}. Using default '${DEFAULT_LEXICAL_FLOOR}'.\n`,
    );
    return DEFAULT_LEXICAL_FLOOR;
  }

  return parsed;
}

function parseFloor(name: string, envValue: string | undefined, fallback: number): number {
  if (!envValue) {
    return fallback;
  }

  const parsed = Number(envValue.trim());
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    process.stderr.write(`[CONFIG WARN] Invalid ${name} value: ${envValue}. Using default '${fallback}'.\n`);
    return fallback;
  }

  return parsed;
}

/**
 * 옛 글의 사실 토큰(숫자, 날짜, 번호, 해시, 영문 식별자) 중 새 글에 있어야 하는 비율의 하한 (#1923).
 * @param envValue - MEMENTO_REMEMBER_MERGE_FACT_FLOOR
 * @returns [0, 1] 안의 값 또는 기본 1
 */
export function parseRememberMergeFactFloor(envValue: string | undefined): number {
  return parseFloor('MEMENTO_REMEMBER_MERGE_FACT_FLOOR', envValue, DEFAULT_MERGE_FACT_FLOOR);
}

/**
 * 옛 글의 낱말 중 새 글에 있어야 하는 비율의 하한 (#1923). 기본 1: 옛 글의 낱말을 하나도 잃지 않을 때만 병합한다.
 * @param envValue - MEMENTO_REMEMBER_MERGE_WORD_FLOOR
 * @returns [0, 1] 안의 값 또는 기본 1
 */
export function parseRememberMergeWordFloor(envValue: string | undefined): number {
  return parseFloor('MEMENTO_REMEMBER_MERGE_WORD_FLOOR', envValue, DEFAULT_MERGE_WORD_FLOOR);
}

const DEFAULT_RELATED_MAX = 3;
const DEFAULT_RELATED_SUMMARY_CHARS = 120;

function parseBoundedInt(
  name: string,
  envValue: string | undefined,
  min: number,
  max: number,
  fallback: number,
): number {
  const trimmed = envValue?.trim();
  if (!trimmed) {
    return fallback;
  }

  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    process.stderr.write(
      `[CONFIG WARN] Invalid ${name} value: ${envValue}. Using default '${fallback}'.\n`,
    );
    return fallback;
  }

  return parsed;
}

/**
 * @param envValue - MEMENTO_REMEMBER_RELATED_MAX
 * @returns integer in [0, 10] or default 3 (0 = related_memories off)
 */
export function parseRememberRelatedMax(envValue: string | undefined): number {
  return parseBoundedInt('MEMENTO_REMEMBER_RELATED_MAX', envValue, 0, 10, DEFAULT_RELATED_MAX);
}

/**
 * @param envValue - MEMENTO_RELATED_MEMORIES_MAX
 * @returns integer in [0, 10] or default 0 (recall, memory_injection 연관 기억 꺼짐, #1932)
 */
export function parseRelatedMemoriesMax(envValue: string | undefined): number {
  return parseBoundedInt('MEMENTO_RELATED_MEMORIES_MAX', envValue, 0, 10, 0);
}

/**
 * @param envValue - MEMENTO_REMEMBER_RELATED_SUMMARY_CHARS
 * @returns integer in [20, 400] or default 120
 */
export function parseRememberRelatedSummaryChars(envValue: string | undefined): number {
  return parseBoundedInt(
    'MEMENTO_REMEMBER_RELATED_SUMMARY_CHARS',
    envValue,
    20,
    400,
    DEFAULT_RELATED_SUMMARY_CHARS,
  );
}
