/**
 * postinstall / auto-setup DB 초기화.
 *
 * - 설치 패키지(tarball): 번들된 `@memento/core` 로 초기화한다. 실패하면 throw(#860, #1038).
 * - 저장소 체크아웃: 초기화하지 않는다(#1861). 의존성 설치는 아무 때나 여러 번 도는 명령이라
 *   `.env` 의 `DB_PATH`(없으면 `~/.memento/memory.db`)가 쓰는 중인 DB 여도 고를 기회가 없다.
 *   체크아웃의 DB 는 `npm run db:init` 이나 서버 기동이 만든다.
 */
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_INIT_TS =
  'packages/memento-core/src/infrastructure/database/sqlite/init.ts';

/** @param {string} projectRoot */
export function isMonorepoCheckout(projectRoot) {
  return existsSync(join(projectRoot, REPO_INIT_TS));
}

function defaultProjectRoot() {
  return join(dirname(fileURLToPath(import.meta.url)), '..', '..');
}

/**
 * @param {{
 *   dbPath?: string,
 *   projectRoot?: string,
 *   loadCore?: () => Promise<{
 *     initializeDatabase: (path?: string) => Promise<unknown>,
 *     closeDatabase: (db: unknown) => void
 *   }>,
 * }} [options]
 * @returns {Promise<boolean>} DB 를 초기화했으면 true, 체크아웃이라 건너뛰었으면 false
 */
export async function runPostinstallDbInit(options = {}) {
  const projectRoot = options.projectRoot ?? defaultProjectRoot();

  // Injectable loadCore always means published-style path (unit tests).
  if (!options.loadCore && isMonorepoCheckout(projectRoot)) {
    return false;
  }

  // #1038: 발행 tarball 에서 @memento/core 는 dist/node_modules 아래에 번들된다.
  // 이 파일은 scripts/lib 에 있어 상위 탐색으로는 거기에 닿지 못하므로 경로로 직접 로드한다.
  const coreEntry = join(projectRoot, 'dist/node_modules/@memento/core/dist/index.js');
  const loadCore = options.loadCore ?? (() => import(pathToFileURL(coreEntry).href));
  const { initializeDatabase, closeDatabase } = await loadCore();
  const db = await initializeDatabase(options.dbPath);
  closeDatabase(db);
  return true;
}
