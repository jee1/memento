/**
 * vitest globalSetup: 시험이 개발자의 홈(~/.memento, ~/.claude 등)과 실제 DB 를 건드리지 못하게 한다 (#1866).
 *
 * - HOME 을 실행마다 새 임시 폴더로 바꾼다. 워커와 시험이 띄우는 자식 프로세스가 물려받는다.
 * - 셸에서 물려받은 데이터 경로 env 를 지운다. 남기면 설정이 import 때 그 경로를 잡아 실제 DB 에 초기화나 마이그레이션이 돈다.
 * - 임시 HOME 의 `.memento` 는 일반 파일이다. 경로를 넘기지 않고 기본 위치에 쓰려는 시험은 그 자리에서 실패한다.
 * - 한계: 시험이 자식 프로세스에 env 를 통째로 새로 넘기며 HOME 을 빼면 자식은 passwd 의 실제 홈을 쓴다.
 *   그런 spawn 은 HOME 을 함께 넘긴다.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// MEMENTO_BENCHMARK_DB_PATH 는 남긴다. nightly 워크플로가 시드한 벤치마크 DB 를 vitest 에 일부러 넘긴다.
const AMBIENT_DATA_PATH_KEYS = [
  'DB_PATH',
  'MEMENTO_BACKUP_DIR',
  'MEMENTO_HOME',
  'MEMENTO_CONFIG_DIR',
  'MEMENTO_HTTP_AUDIT_LOG_PATH',
  'DIAGNOSTICS_LOG_DIR',
  'MEMENTO_RANKING_PREVIEW_CACHE_DIR',
  'MEMENTO_RANKING_WEIGHTS_PATH',
  'MEMENTO_SEARCH_BENCHMARK_DIR',
];

export const TEST_HOME_TRIPWIRE =
  '시험은 기본 경로(~/.memento)를 쓰지 않는다. DB 와 폴더 경로를 인자로 넘긴다 (#1866).\n';

export default function setup(): () => void {
  const home = mkdtempSync(join(tmpdir(), 'memento-test-home-'));
  writeFileSync(join(home, '.memento'), TEST_HOME_TRIPWIRE);
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  for (const key of AMBIENT_DATA_PATH_KEYS) delete process.env[key];
  return () => rmSync(home, { recursive: true, force: true });
}
