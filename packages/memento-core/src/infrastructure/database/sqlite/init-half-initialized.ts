import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DOCTOR_REPORT_HINT } from '../../../domains/telemetry/usage/usage-report.js';
import { applySchema } from './apply-schema.js';
import { log } from './init-log.js';
import { dropAllSchemaObjects } from './init-bootstrap-new-db.js';
import { configureSqliteSession } from './init-sqlite-session.js';
import { createBackupFile, ensureBackupDir } from '../../../shared/utils/backup-file-mode.js';

interface Seed {
  rows: number;
  keys: Set<string> | null;
}

type Judgement = 'not-half-initialized' | 'gone' | 'empty' | 'has-rows' | 'partial-baseline';

const LEAVE_IT =
  '저장된 행이 있거나 기록이 일부만 있어 자동으로 고치지 않았습니다. 저장한 기억이 필요 없다면 서버를 모두 끝내고 DB 파일과 같은 이름의 -wal, -shm 파일을 ' +
  '다른 폴더로 옮긴 뒤 다시 시작하세요. 새 DB 로 시작합니다. 기억이 필요하면 파일을 그대로 두고 보고해 주세요. 자세한 절차: ' +
  'https://github.com/jee1/memento/blob/main/docs/operations/ko/npx-troubleshooting.md';

/**
 * 2.3.15 이하는 새 DB 에 schema.sql 표를 만든 뒤 버전 기준선을 따로 기록했다. 그 사이에 죽은 DB 는 표만 있고 기록이 없어
 * 매 기동이 002 의 duplicate column 으로 죽는다 (#1986). 그 DB 가 비었으면 백업한 뒤 객체를 모두 지워 새 DB 로 다시 만들게 하고 true 를 돌려준다.
 * 어느 판의 schema.sql 로 만들었는지 몰라도 되게 기준선을 찍지 않고 다시 만든다. 자료가 있거나 기록이 일부만 있으면 손대지 않고 할 일을 알리는 오류를 던진다.
 */
export async function clearHalfInitializedDatabase(db: Database.Database): Promise<boolean> {
  // init.ts 가 표를 본 뒤 다른 프로세스가 지웠으면 기록도 표도 없다. 그 DB 는 새 DB 경로로 보낸다
  if (!lacksBaseline(db)) return !db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('memory_item', 'core_memory', 'knowledge_vault')`).get();

  const seedRows = await seedRowCounts();
  // VACUUM INTO 는 트랜잭션 안에서 돌지 않아 백업은 잠금 밖에서 한다. 잠금 안에서 다시 판정해 그사이 다른 프로세스가 지웠거나
  // 새로 만들었으면 그 상태를 따른다. 잠금 안에서도 비었으면 백업 뒤 자료가 생기지 않았다는 뜻이다.
  const backup = judge(db, seedRows) === 'empty' ? backUp(db) : undefined;
  db.exec('BEGIN IMMEDIATE');
  try {
    const state = judge(db, seedRows);
    if (state === 'has-rows' || state === 'partial-baseline') throw halfInitializedError(db.name, backup?.error ? undefined : backup?.path);
    if (state === 'empty' && !backup) {
      // 잠금 밖에서는 비지 않았던 DB 가 그사이 비었다. 백업부터 다시 한다
      db.exec('COMMIT');
      return clearHalfInitializedDatabase(db);
    }
    if (state === 'empty') {
      if (backup?.error) throw backupFailedError(db.name, backup.path, backup.error);
      dropAllSchemaObjects(db);
    }
    db.exec('COMMIT');
    if (state === 'empty') log('[OK] 표만 있고 마이그레이션 기록이 없던 빈 DB 를 백업한 뒤 비웠습니다. 새 DB 로 다시 만듭니다 (#1986)');
    return state !== 'not-half-initialized';
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // COMMIT 이 실패해 트랜잭션이 이미 끝났으면 되돌릴 것이 없다
    }
    throw error;
  }
}

/**
 * 백업 경로와, 실패했으면 그 오류. BackupManager 는 쓰지 않는다. 같은 DB 를 함께 연 프로세스들이 같은 backups 폴더에서
 * 돌리면 서로의 작업 중 파일을 지워 실패한다. VACUUM INTO 는 읽기 스냅숏 하나로 새 파일을 써서 다른 프로세스의 쓰기와 겹쳐도 일관된다.
 */
function backUp(db: Database.Database): { path: string; error?: unknown } {
  const dir = join(dirname(db.name), 'backups');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const path = join(dir, `memory-backup-half-initialized-${stamp}-${randomUUID().slice(0, 8)}.db`);
  let created = false;
  try {
    // 백업은 원본 DB 보다 넓게 열리지 않게 만든다. VACUUM INTO 는 미리 만든 빈 파일에 쓴다.
    ensureBackupDir(dir, dirname(db.name));
    createBackupFile(path, db.name);
    created = true;
    db.prepare('VACUUM INTO ?').run(path);
    return { path };
  } catch (error) {
    // 덜 쓴 파일이 백업 이름으로 남지 않게 지운다
    if (created) {
      try {
        rmSync(path, { force: true });
      } catch {
        // 지우지 못해도 백업 실패 오류(backupFailedError)를 그대로 낸다
      }
    }
    return { path, error };
  }
}

function backupFailedError(dbPath: string, backupPath: string, cause: unknown): Error {
  const message = cause instanceof Error ? cause.message : String(cause);
  return new Error(
    `[memento] 표만 있고 마이그레이션 기록이 없는 DB(${dbPath})를 다시 만들기 전에 백업(${backupPath})을 만들지 못해 아무것도 지우지 않았습니다(${message}). ` +
      `백업 폴더(${dirname(backupPath)})의 디스크 공간과 쓰기 권한을 확인한 뒤 서버를 다시 시작하세요.`,
    { cause }
  );
}

/**
 * 002 의 열(memory_item.origin_source)이 있는데 002 기록이 없으면 schema.sql 이 만들고 기준선을 못 쓴 DB 다.
 * 마이그레이션으로 그 열이 생긴 DB 는 002 기록이 늘 함께 있다.
 */
function lacksBaseline(db: Database.Database): boolean {
  if (!db.prepare(`SELECT 1 FROM pragma_table_info('memory_item') WHERE name = 'origin_source'`).get()) return false;
  return !versionRows(db).includes('2.0');
}

function versionRows(db: Database.Database): string[] {
  if (!db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='memento_schema_version'`).get()) return [];
  return db.prepare(`SELECT version FROM memento_schema_version`).pluck().all() as string[];
}

function judge(db: Database.Database, seedRows: Map<string, Seed>): Judgement {
  if (!db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_item'`).get()) return 'gone';
  if (!lacksBaseline(db)) return 'not-half-initialized';
  if (versionRows(db).length > 0) return 'partial-baseline';
  return hasRowsBeyondSeeds(db, seedRows) ? 'has-rows' : 'empty';
}

/**
 * 새 DB 의 같은 표보다 행이 많거나, 기본 키가 있는 표에 새 DB 에 없는 키의 행이 있으면 자료로 본다.
 * 셀 수 없는 표는 자료가 있다고 본다.
 */
function hasRowsBeyondSeeds(db: Database.Database, seeds: Map<string, Seed>): boolean {
  for (const name of userTables(db)) {
    try {
      const seed = seeds.get(name);
      if (count(db, name) > (seed?.rows ?? 0)) return true;
      if (seed?.keys && keysOf(db, name).some(key => !seed.keys?.has(key))) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function userTables(db: Database.Database): string[] {
  return db
    .prepare(
      `SELECT name FROM pragma_table_list WHERE schema = 'main' AND type IN ('table', 'virtual', 'shadow')
       AND name NOT LIKE 'sqlite_%' AND name <> 'memento_schema_version' ORDER BY type <> 'virtual'`
    )
    .pluck()
    .all() as string[];
}

/**
 * schema.sql 이 처음부터 넣는 행. relation_type_registry 의 기본 관계와 FTS5, vec0 부속 표의 설정 행이다.
 * 부속 표는 연결에 따라 pragma_table_list 가 shadow 로 표시하지 않기도 해서 표시로 빼지 않고 이 수와 비교한다.
 */
async function seedRowCounts(): Promise<Map<string, Seed>> {
  const fresh = new Database(':memory:');
  try {
    await configureSqliteSession(fresh);
    applySchema(fresh);
    const seeds = new Map<string, Seed>();
    for (const name of userTables(fresh)) {
      const rows = count(fresh, name);
      if (rows > 0) seeds.set(name, { rows, keys: primaryKey(fresh, name).length > 0 ? new Set(keysOf(fresh, name)) : null });
    }
    return seeds;
  } finally {
    fresh.close();
  }
}

function quote(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function count(db: Database.Database, table: string): number {
  return db.prepare(`SELECT COUNT(*) FROM "${table.replaceAll('"', '""')}"`).pluck().get() as number;
}

function primaryKey(db: Database.Database, table: string): string[] {
  return db.prepare(`SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk`).pluck().all(table) as string[];
}

/** 기본 키 값을 JSON 배열 글로. 기본 키가 없는 표는 빈 목록. */
function keysOf(db: Database.Database, table: string): string[] {
  const columns = primaryKey(db, table);
  if (columns.length === 0) return [];
  return db.prepare(`SELECT json_array(${columns.map(quote).join(', ')}) FROM "${table.replaceAll('"', '""')}"`).pluck().all() as string[];
}

function halfInitializedError(dbPath: string, backupPath: string | undefined): Error {
  const files = `DB 파일: ${dbPath} (같은 폴더의 ${basename(dbPath)}-wal, ${basename(dbPath)}-shm 도 함께)` + (backupPath ? `. 만든 백업: ${backupPath}` : '');
  return new Error(
    `[memento] DB 에 표는 있지만 마이그레이션 기록이 없습니다. 이전 판이 처음 DB 를 만들다 멈춘 흔적입니다 (#1986). ${files}. ${LEAVE_IT} ${DOCTOR_REPORT_HINT}`
  );
}
