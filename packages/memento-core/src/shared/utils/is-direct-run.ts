/* eslint-disable security/detect-non-literal-fs-filename -- argv[1] 은 이 프로세스의 진입 스크립트 경로다 */
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * 이 모듈이 `node <파일>` 로 직접 실행된 진입점인지 판별한다 (#1861, #1864).
 *
 * 확장자로 판정(`argv[1].endsWith('x.ts')`)하면 빌드된 `x.js` 가 아무 일 없이 끝난다.
 * 모듈을 import 만 하는 프로세스도 이 판정을 지나므로, argv[1] 이 파일이 아니어도(`node -`) 던지지 않는다.
 */
export function isDirectRun(moduleUrl: string, argv1: string | undefined = process.argv[1]): boolean {
  if (!argv1) return false;
  const modulePath = fileURLToPath(moduleUrl);
  // `node dist/server/index` 처럼 확장자 없이 실행해도 Node 는 `.js` 를 찾아 연다. 같은 후보를 본다.
  return [argv1, `${argv1}.js`].some((candidate) => realPathOf(candidate) === modulePath);
}

function realPathOf(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}
