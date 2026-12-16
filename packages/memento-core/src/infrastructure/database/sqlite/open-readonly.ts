/* eslint-disable security/detect-non-literal-fs-filename -- DB 경로는 env 설정과 운영자 CLI 인자에서 온다. */
import Database from 'better-sqlite3';
import fs from 'fs';
import { MigrationDetector } from './migration/migration-detector.js';

const HOW_TO_MIGRATE =
  '조회 명령은 DB 를 고치지 않습니다. 새 버전 서버를 기동하면 적용됩니다. 저장소 체크아웃에서는 서버를 멈추고 npm run db:migrate 를 실행해도 됩니다.';

/**
 * 조회만 하는 CLI 와 스크립트가 DB 를 여는 한 곳 (#1874).
 * 파일을 만들거나 스키마를 고치지 않는다. 낡은 스키마면 고치지 않고 던진다.
 * `initializeDatabase` 는 마이그레이션을 돌리므로 조회에 쓰지 않는다. 닫을 때는 `db.close()` 를 부른다.
 *
 * ponytail: WAL DB 는 `-wal`, `-shm` 이 없고 폴더가 읽기 전용이면 열리지 않는다.
 * immutable 로 우회하면 서버가 쓰는 중에 틀린 값을 읽어서 쓰지 않는다.
 */
export async function openReadonlyDatabase(dbPath: string): Promise<Database.Database> {
  if (!fs.existsSync(dbPath)) {
    throw new Error(`DB 파일이 없습니다: ${dbPath} (조회 명령은 DB 를 만들지 않습니다. DB_PATH 를 확인하세요)`);
  }
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    db.pragma('busy_timeout = 60000');

    // vec0 표는 확장을 로드해야 읽힌다. 없으면 재색인 --dry-run 이 주인 없는 행을 0건으로 낸다 (#1893).
    try {
      const { getLoadablePath } = await import('sqlite-vec');
      db.loadExtension(getLoadablePath());
    } catch (error) {
      process.stderr.write(`sqlite-vec 확장 로드 실패, 벡터 표는 읽지 않습니다: ${String(error)}\n`);
    }
    // 감지기는 조회 실패를 「적용된 버전 없음」으로 보고, 버전 테이블이 없으면 만들려고 한다.
    // 열 수 없는 파일(원래 오류)과 테이블 없는 DB 는 여기서 끝낸다.
    const versionTable = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memento_schema_version'")
      .get();
    if (!versionTable) {
      throw new Error(`스키마 버전 테이블이 없습니다. 초기화되지 않았거나 아주 낡은 DB 입니다. ${HOW_TO_MIGRATE}`);
    }
    const { pendingMigrations } = await new MigrationDetector().detectPendingMigrations(db);
    if (pendingMigrations.length > 0) {
      const versions = pendingMigrations.map((pending) => pending.migration.version).join(', ');
      throw new Error(
        `DB 스키마가 이 코드보다 낡았습니다. 대기 중인 마이그레이션 ${pendingMigrations.length}개: ${versions}. ` +
          HOW_TO_MIGRATE,
      );
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
