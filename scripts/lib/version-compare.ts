import { execFileSync } from 'node:child_process';

/** `x.y.z` 버전을 숫자 튜플로 비교한다. 비교 불가 형식이면 null. */
export function compareVersions(a: string, b: string): number | null {
  const pa = a.split('.').map((n) => Number.parseInt(n, 10));
  const pb = b.split('.').map((n) => Number.parseInt(n, 10));
  if (pa.length !== 3 || pb.length !== 3 || pa.some(Number.isNaN) || pb.some(Number.isNaN)) {
    return null;
  }
  for (let i = 0; i < 3; i += 1) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** 직전 태그의 바로 앞 태그. 없으면 null. */
export function readPreviousTag(root: string, lastTag: string | null): string | null {
  if (lastTag === null) return null;
  try {
    const tag = execFileSync('git', ['describe', '--tags', '--abbrev=0', `${lastTag}^`], {
      cwd: root,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return tag === '' ? null : tag;
  } catch {
    return null;
  }
}
