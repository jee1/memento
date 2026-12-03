/**
 * remember write-path near-duplicate policy (Issue #730)
 */

import { LOCAL_EMBEDDING_MODEL } from '../config/embedding-models.js';

type RememberDedupMode = 'warn' | 'strict' | 'off';

const DEFAULT_THRESHOLD = LOCAL_EMBEDDING_MODEL.memorySimilarity.rememberDedup;
const DEFAULT_LEXICAL_FLOOR = 0.3;
const DEFAULT_MERGE_LEXICAL_FLOOR = 0.7;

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

/**
 * @param envValue - MEMENTO_REMEMBER_DEDUP_MERGE_LEXICAL_FLOOR
 * @returns valid floor in [0, 1] or default 0.7 (0 = merge gate disabled)
 */
export function parseRememberDedupMergeLexicalFloor(envValue: string | undefined): number {
  if (!envValue) {
    return DEFAULT_MERGE_LEXICAL_FLOOR;
  }

  const parsed = Number(envValue.trim());
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    process.stderr.write(
      `[CONFIG WARN] Invalid MEMENTO_REMEMBER_DEDUP_MERGE_LEXICAL_FLOOR value: ${envValue}. Using default '${DEFAULT_MERGE_LEXICAL_FLOOR}'.\n`,
    );
    return DEFAULT_MERGE_LEXICAL_FLOOR;
  }

  return parsed;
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
