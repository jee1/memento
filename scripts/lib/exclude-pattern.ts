import { matchesGlob } from 'node:path';

/**
 * 점검 스크립트의 `--exclude` 규칙. `**` 가 든 패턴은 glob 으로, 나머지는 경로 일부로 맞춘다.
 * 디렉터리는 `isDirectory` 를 켜고 넘긴다. 그래야 `dist` 아래 전체를 빼는 패턴이 디렉터리 자체에도 맞는다.
 */
export function isExcluded(relativePath: string, patterns: readonly string[], isDirectory = false): boolean {
  const target = isDirectory ? `${relativePath}/_` : relativePath;
  return patterns.some((pattern) =>
    pattern.includes('**') ? matchesGlob(target, pattern) : relativePath.includes(pattern),
  );
}
