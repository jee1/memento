/**
 * 같은 일의 앞 기록과 새 기록을 이을지 묻는 기능의 상태.
 * Env: MEMENTO_MEMORY_LINK. off(기본) | record(답만 기록)
 */

export type MemoryLinkMode = 'off' | 'record';

export function parseMemoryLinkMode(envValue: string | undefined): MemoryLinkMode {
  const normalized = envValue?.trim().toLowerCase();
  if (!normalized || normalized === 'off') {
    return 'off';
  }

  if (normalized === 'record') {
    return 'record';
  }

  process.stderr.write(
    `[CONFIG WARN] Invalid MEMENTO_MEMORY_LINK value: ${envValue}. Using default 'off'.\n`,
  );
  return 'off';
}