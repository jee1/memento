import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * 열린 DB 를 같은 폴더의 backups/memory-backup-<label>-<시각>-<임의 8자>.db 로 복사하고, 그 경로와 실패했으면 그 오류를 돌려준다.
 * BackupManager 는 쓰지 않는다. 같은 DB 를 함께 연 프로세스들이 같은 backups 폴더에서 돌리면 서로의 작업 중 파일을 지워 실패한다.
 * VACUUM INTO 는 읽기 스냅숏 하나로 새 파일을 써서 다른 프로세스의 쓰기와 겹쳐도 일관된다. 트랜잭션 안에서는 돌지 않는다.
 * 이 이름은 BackupManager 의 정리 규칙(번호 붙은 자동 백업, 시각만 있는 운영자 백업)에 걸리지 않아 지워지지 않는다.
 */
export function backUpBesideDatabase(db: Database.Database, label: string): { path: string; error?: unknown } {
  const dir = join(dirname(db.name), 'backups');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const path = join(dir, `memory-backup-${label}-${stamp}-${randomUUID().slice(0, 8)}.db`);
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- 열린 DB 파일 옆 고정 이름 폴더다. 외부 입력이 닿지 않는다.
    mkdirSync(dir, { recursive: true });
    db.prepare('VACUUM INTO ?').run(path);
    return { path };
  } catch (error) {
    return { path, error };
  }
}
