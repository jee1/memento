/**
 * #1986 — 2.3.15 이하는 새 DB 에 schema.sql 표를 만든 뒤 버전 기준선을 따로 기록했다. 그 사이에 죽은 DB 는 표만 있고 기록이 없어
 * 매 기동이 002 의 duplicate column 으로 죽었다. 비었으면 백업한 뒤 새 DB 로 다시 만들고, 자료가 있으면 손대지 않고 할 일을 알린다.
 * half-initialized-by-2.3.14.db.gz 는 2.3.14 태그의 schema.sql 을 그 판의 bootstrap 처럼 빈 버전 표 뒤에 적용한 DB 다.
 */
import Database from 'better-sqlite3';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applySchema } from '../packages/memento-core/src/infrastructure/database/sqlite/apply-schema.js';
import { configureSqliteSession } from '../packages/memento-core/src/infrastructure/database/sqlite/init-sqlite-session.js';
import { clearHalfInitializedDatabase } from '../packages/memento-core/src/infrastructure/database/sqlite/init-half-initialized.js';
import { closeDatabase, initializeDatabase } from '../packages/memento-core/src/infrastructure/database/sqlite/init.js';
import { MigrationDetector } from '../packages/memento-core/src/infrastructure/database/sqlite/migration/migration-detector.js';

const FIXTURE = join(import.meta.dirname, 'fixtures/upgrade-db/half-initialized-by-2.3.14.db.gz');
const VERSION_TABLE = `CREATE TABLE memento_schema_version (version TEXT PRIMARY KEY, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  migration_name TEXT NOT NULL, checksum TEXT, applied_by TEXT DEFAULT 'system', description TEXT)`;

async function halfInitialized(path: string, prepare: (db: Database.Database) => void = () => {}): Promise<void> {
  const db = new Database(path);
  await configureSqliteSession(db);
  applySchema(db);
  prepare(db);
  db.close();
}

function objects(path: string): unknown[] {
  const db = new Database(path, { readonly: true });
  try {
    return db.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name`).all();
  } finally {
    db.close();
  }
}

function scalar(path: string, sql: string): unknown {
  const db = new Database(path, { readonly: true });
  try {
    return db.prepare(sql).pluck().get();
  } finally {
    db.close();
  }
}

describe('a DB an old release left with tables but no migration baseline (#1986)', () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'memento-1986-'));
    path = join(dir, 'memory.db');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ['current schema.sql without a version table', (p: string) => halfInitialized(p)],
    ['current schema.sql with the empty version table the old bootstrap made', (p: string) => halfInitialized(p, db => db.exec(VERSION_TABLE))],
    ['2.3.14 schema.sql', async (p: string) => writeFileSync(p, gunzipSync(readFileSync(FIXTURE)))],
  ])('rebuilds an empty one from %s as a fresh DB after a backup', async (_shape, make) => {
    await make(path);
    const fresh = join(dir, 'fresh.db');
    closeDatabase(await initializeDatabase(fresh));

    closeDatabase(await initializeDatabase(path));

    expect(objects(path)).toEqual(objects(fresh));
    const migrations = (await new MigrationDetector().detectAllMigrations()).length;
    expect(scalar(path, 'SELECT COUNT(*) FROM memento_schema_version')).toBe(migrations);
    expect(readdirSync(join(dir, 'backups')).filter(f => f.endsWith('.db'))).toHaveLength(1);
    closeDatabase(await initializeDatabase(path));
  });

  it.each([
    ['core_memory', `INSERT INTO core_memory (core_id, key, value) VALUES ('c1', 'k', 'kept')`, 'SELECT value FROM core_memory', 'kept'],
    [
      'relation_type_registry beyond its seed rows',
      `INSERT INTO relation_type_registry (type_name, category) VALUES ('mine', 'custom')`,
      `SELECT category FROM relation_type_registry WHERE type_name = 'mine'`,
      'custom',
    ],
    [
      'relation_type_registry with a seed row swapped for a row of its own',
      `DELETE FROM relation_type_registry WHERE rowid = (SELECT MIN(rowid) FROM relation_type_registry);
       INSERT INTO relation_type_registry (type_name, category) VALUES ('mine', 'custom')`,
      `SELECT category FROM relation_type_registry WHERE type_name = 'mine'`,
      'custom',
    ],
  ])('leaves a DB with rows in %s untouched and says what to do', async (_table, insert, read, value) => {
    await halfInitialized(path, db => db.exec(insert));
    const before = objects(path);

    await expect(initializeDatabase(path)).rejects.toThrow(`DB 파일: ${path} (같은 폴더의 memory.db-wal, memory.db-shm 도 함께)`);
    await expect(initializeDatabase(path)).rejects.toThrow(/자동으로 고치지 않았습니다/);

    expect(objects(path)).toEqual(before);
    expect(scalar(path, read)).toBe(value);
  });

  it.skipIf(process.platform === 'win32')('makes the backup no more open than the DB and its folder, whatever the umask', async () => {
    await halfInitialized(path);
    chmodSync(path, 0o600);
    chmodSync(dir, 0o750);
    const umask = process.umask(0o002);
    try {
      closeDatabase(await initializeDatabase(path));
    } finally {
      process.umask(umask);
    }
    const backups = readdirSync(join(dir, 'backups')).filter(f => f.startsWith('memory-backup-half-initialized-'));
    expect(backups).toHaveLength(1);
    expect(statSync(join(dir, 'backups', backups[0]!)).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'backups')).mode & 0o777).toBe(0o750);
  });

  it('leaves a DB with some baseline rows untouched', async () => {
    await halfInitialized(path, db => {
      db.exec(VERSION_TABLE);
      db.exec(`INSERT INTO memento_schema_version (version, migration_name) VALUES ('10.0', 'only-one')`);
    });
    const before = objects(path);

    await expect(initializeDatabase(path)).rejects.toThrow(/자동으로 고치지 않았습니다/);

    expect(objects(path)).toEqual(before);
  });

  it('sends a DB another process emptied after the table check to the fresh DB path', async () => {
    const db = new Database(path);
    try {
      await configureSqliteSession(db);
      // init.ts 가 memory_item 을 본 뒤 다른 프로세스가 모두 지운 상태
      await expect(clearHalfInitializedDatabase(db)).resolves.toBe(true);
    } finally {
      db.close();
    }
  });

  it('drops nothing when the backup cannot be written', async () => {
    await halfInitialized(path);
    writeFileSync(join(dir, 'backups'), 'a file where the backup folder goes');
    const before = objects(path);

    await expect(initializeDatabase(path)).rejects.toThrow(`DB(${path})를 다시 만들기 전에 백업(${join(dir, 'backups', 'memory-backup-half-initialized-')}`);

    expect(objects(path)).toEqual(before);
    expect(existsSync(join(dir, 'backups'))).toBe(true);
  });
});
