/**
 * #1881 — 저장소 코드 1.19.3~1.22.0 으로 만든 DB 에 db:record-old-schema-baseline 을 돌린 뒤 지금 코드로 올린다.
 * fixture (tests/fixtures/upgrade-db):
 * - created-by-<태그>.db.gz: 그 태그의 packages init 으로 만든 빈 DB. schema.sql 표와 기록 '2.0' 한 줄.
 * - seeded-by-1.22.0-src.db.gz: 1.22.0 태그의 packages 코드로 합성 기억을 넣은 DB. 기록 '2.0','3.0', 옛 형식(TEXT) 임베딩 4건,
 *   옛 방향(episodic→semantic) extracted_from 관계 1건, core 기억 1건(version 칸 없음).
 */
import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDatabase, createMementoCore, createToolContext, initializeDatabase, shutdownServices } from '@memento/core';
import { RecallTool } from '../packages/memento-core/src/domains/memory/recall/recall-tool.js';
import { RememberTool } from '../packages/memento-core/src/domains/memory/remember/remember-tool.js';
import { configureSqliteSession } from '../packages/memento-core/src/infrastructure/database/sqlite/init-sqlite-session.js';
import { MigrationDetector } from '../packages/memento-core/src/infrastructure/database/sqlite/migration/migration-detector.js';
import { diffSchemas, readSchemaShape } from '../scripts/lib/schema-diff.js';
import {
  CONTAINED_IN_OLD_SCHEMA_SQL,
  OLD_SCHEMA_SQL_BASELINE_CHECKSUM,
  recordOldSchemaBaseline,
} from '../packages/memento-server/src/scripts/record-old-schema-baseline.js';

const FIXTURES = join(import.meta.dirname, 'fixtures/upgrade-db');
// 이 명령은 @memento/core 의 dist 를 부른다. CI 의 test-root 잡은 먼저 core 를 빌드한다 (#2091).
const SCRIPT = join(import.meta.dirname, '..', 'packages', 'memento-server', 'src', 'scripts', 'record-old-schema-baseline.ts');
const TSX = import.meta.resolve('tsx');
const CORE_ENTRY = join(import.meta.dirname, '..', 'packages/memento-core/src/index.ts');
const OLD_TAGS = ['1.19.3', '1.20.0', '1.21.0', '1.22.0'];
const CONTAINED_VERSIONS = CONTAINED_IN_OLD_SCHEMA_SQL.map((c) => c.version).sort();

/**
 * 올린 DB 와 새 DB 사이에 남는 차이.
 * - core_memory.version: 010 이 DEFAULT 0 으로 더하고 새 DB 의 schema.sql 은 DEFAULT 1 이다. 앱의 core_memory INSERT 는 version 을
 *   늘 직접 넣는다(맨 아래 시험이 고정). 1.23.0 이후 DB 는 010 을 기준선으로 건너뛰어 이 차이가 없다.
 * - memory_item.created_at: upgrade-from-releases.spec.ts 의 ALLOWED_DIFFERENCES 설명과 같다.
 */
const ALLOWED_DIFFERENCES = [
  { change: 'differs', object: 'column', name: 'core_memory.version' },
  { change: 'differs', object: 'column', name: 'memory_item.created_at' },
];

function readOnly<T>(path: string, read: (db: Database.Database) => T): T {
  const db = new Database(path, { readonly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

function versions(path: string): Array<{ version: string; checksum: string | null }> {
  return readOnly(path, (db) =>
    db.prepare(`SELECT version, checksum FROM memento_schema_version ORDER BY version`).all() as Array<{ version: string; checksum: string | null }>,
  );
}

function highestApplied(path: string): number {
  return readOnly(path, (db) => db.prepare('SELECT MAX(CAST(version AS REAL)) FROM memento_schema_version').pluck().get() as number);
}

function snapshot(path: string) {
  return readOnly(path, (db) => ({
    items: db.prepare(`SELECT id, type, content, tags, importance, pinned, privacy_scope, created_at FROM memory_item ORDER BY id`).all(),
    relations: db
      .prepare(`SELECT source_id, target_id, relation_type, confidence FROM memory_relation ORDER BY relation_type, source_id`)
      .all() as Array<{ source_id: string; target_id: string; relation_type: string; confidence: number }>,
    vault: db.prepare(`SELECT * FROM knowledge_vault ORDER BY 1`).all(),
    core: db.prepare(`SELECT core_id, agent_id, key, value, always_load FROM core_memory ORDER BY core_id`).all(),
    anchors: db.prepare(`SELECT agent_id, slot, memory_id FROM anchor ORDER BY agent_id, slot`).all(),
    integrity: db.pragma('integrity_check', { simple: true }),
  }));
}

describe('db:record-old-schema-baseline (#1881)', () => {
  let dir: string;
  let dbPath: string;
  let newest: number;

  const backups = () => {
    try {
      return readdirSync(join(dir, 'data', 'backups')).filter((f) => f.startsWith('memory-backup-old-schema-baseline-'));
    } catch {
      return [];
    }
  };
  const restore = (fixture: string) => writeFileSync(dbPath, gunzipSync(readFileSync(join(FIXTURES, `${fixture}.db.gz`))));
  const upgrade = async () => closeDatabase(await initializeDatabase(dbPath));
  /** 지금 판 서버처럼 따로 뜬 프로세스에서 올린다. 실패한 initializeDatabase 는 연결을 닫지 않아 같은 프로세스에서 돌리면 DB 를 쥔 채 남는다 */
  const upgradeInChild = () => {
    const script = `const { initializeDatabase } = await import(${JSON.stringify(CORE_ENTRY)}); await initializeDatabase(process.env.DB_PATH);`;
    return spawnSync(process.execPath, ['--import', TSX, '--input-type=module', '-e', script], {
      env: { ...process.env, HOME: join(dir, 'home'), DB_PATH: dbPath },
      encoding: 'utf8',
      timeout: 120_000,
    });
  };
  const recordedVersions = () => versions(dbPath).filter((v) => v.checksum === OLD_SCHEMA_SQL_BASELINE_CHECKSUM).map((v) => v.version).sort();

  beforeAll(async () => {
    newest = (await new MigrationDetector().detectAllMigrations())
      .map(({ migration }) => Number(migration.version))
      .reduce((max, v) => Math.max(max, v), 0);
  });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'memento-1881-'));
    mkdirSync(join(dir, 'data'));
    dbPath = join(dir, 'data', 'memory.db');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('names each recorded version as the migration of that version is named', async () => {
    const byVersion = new Map((await new MigrationDetector().detectAllMigrations()).map(({ migration }) => [migration.version, migration.name]));
    expect(CONTAINED_IN_OLD_SCHEMA_SQL.map((c) => [c.version, c.name])).toEqual(CONTAINED_IN_OLD_SCHEMA_SQL.map((c) => [c.version, byVersion.get(c.version)]));
  });

  it.each(OLD_TAGS)('lets a DB created by %s, stuck at 004, reach the newest migration with the schema of a fresh DB', async (tag) => {
    restore(`created-by-${tag}`);
    // 고치기 전: 지금 코드는 004 에서 멈춘다. 그 시도에서 003 이 적용되어 '3.0' 이 남는다
    const stuck = upgradeInChild();
    expect(stuck.status).not.toBe(0);
    expect(`${stuck.stdout}${stuck.stderr}`).toContain('anchor table already exists');
    expect(versions(dbPath).map((v) => v.version)).toEqual(['2.0', '3.0']);

    const before = readFileSync(dbPath);
    expect(recordOldSchemaBaseline(dbPath, { apply: false })).toEqual({ status: 'applicable', versions: CONTAINED_IN_OLD_SCHEMA_SQL.map((c) => c.version) });
    expect(readFileSync(dbPath).equals(before)).toBe(true);
    expect(backups()).toEqual([]);

    expect(recordOldSchemaBaseline(dbPath, { apply: true })).toMatchObject({ status: 'recorded' });
    expect(recordedVersions()).toEqual(CONTAINED_VERSIONS);
    expect(backups()).toHaveLength(1);

    await upgrade();
    expect(highestApplied(dbPath)).toBe(newest);
    const fresh = await initializeDatabase(join(dir, 'fresh.db'));
    const freshShape = readSchemaShape(fresh);
    closeDatabase(fresh);
    expect(readOnly(dbPath, (db) => diffSchemas(freshShape, readSchemaShape(db)))).toEqual(ALLOWED_DIFFERENCES);

    expect(recordOldSchemaBaseline(dbPath, { apply: true })).toMatchObject({ status: 'not-applicable' });
    expect(backups()).toHaveLength(1);
  });

  it('records a DB that was never opened by a newer release (only the 2.0 record)', async () => {
    restore('created-by-1.22.0');

    expect(recordOldSchemaBaseline(dbPath, { apply: true })).toMatchObject({ status: 'recorded' });
    await upgrade();

    expect(highestApplied(dbPath)).toBe(newest);
  });

  it('keeps the memories of a 1.22.0 DB with data, flipping only the old-direction extracted_from once', async () => {
    restore('seeded-by-1.22.0-src');
    const before = snapshot(dbPath);

    expect(recordOldSchemaBaseline(dbPath, { apply: true })).toMatchObject({ status: 'recorded' });
    await upgrade();

    expect(highestApplied(dbPath)).toBe(newest);
    expect(readOnly(dbPath, (db) => db.prepare(`SELECT COUNT(*) FROM memory_embedding WHERE typeof(embedding) = 'text'`).pluck().get())).toBe(0);
    // 026 은 옛 방향 extracted_from 을 뒤집는다. 그 판의 코드가 그 방향으로 썼다
    const flipped = before.relations.map((r) =>
      r.relation_type === 'extracted_from' ? { ...r, source_id: r.target_id, target_id: r.source_id } : r,
    );
    const after = snapshot(dbPath);
    expect(after).toEqual({ ...before, relations: flipped });
    expect(after.integrity).toBe('ok');
    expect(before.relations.filter((r) => r.relation_type === 'extracted_from')).toHaveLength(1);

    await upgrade();
    expect(snapshot(dbPath)).toEqual(after);
  });

  it('remembers and recalls after upgrading a 1.22.0 DB with data', async () => {
    restore('seeded-by-1.22.0-src');
    recordOldSchemaBaseline(dbPath, { apply: true });
    await upgrade();

    const core = await createMementoCore({ dbPath });
    try {
      const context = createToolContext(core.db, core.services);
      const saved = await new RememberTool().handle({ type: 'semantic', content: 'synthetic check for 1881 upgrade' }, context);
      expect(saved.isError).toBeFalsy();
      const found = await new RecallTool().handle({ query: 'synthetic check for 1881', memory_types: ['semantic'] }, context);
      expect(JSON.stringify(found)).toContain('synthetic check for 1881 upgrade');
    } finally {
      await shutdownServices(core.services);
      closeDatabase(core.db);
    }
  });

  it.each([
    ['DROP INDEX idx_anchor_agent_slot', 'idx_anchor_agent_slot'],
    ['DROP INDEX idx_memory_relation_type', 'idx_memory_relation_type'],
    ['DROP INDEX idx_memory_link_source', 'idx_memory_link_source'],
    ['column memory_item.subject', 'memory_item.subject'],
    ['column memory_item.owner_id', 'memory_item.owner_id'],
    ['column memory_item.version_series_id', 'memory_item.version_series_id'],
    ['DROP INDEX idx_memory_item_session_id', 'idx_memory_item_session_id'],
    ['DROP INDEX idx_memory_item_num_times', 'idx_memory_item_num_times'],
    ['DROP INDEX idx_kg_triple_spo', 'idx_kg_triple_spo'],
    ['DROP TABLE process_attribute', 'process_attribute.process_id'],
    // 표, 칸, 색인은 모두 있고 CREATE 문의 UNIQUE 만 없다
    [
      `DROP TABLE kg_triple;
       CREATE TABLE kg_triple (id TEXT PRIMARY KEY, subject TEXT NOT NULL, predicate TEXT NOT NULL, object TEXT NOT NULL, owner_id TEXT NULL,
         process_id TEXT NULL, session_id TEXT NULL, representative_memory_id TEXT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);
       CREATE INDEX idx_kg_triple_spo ON kg_triple(subject, predicate, object);
       CREATE INDEX idx_kg_triple_representative ON kg_triple(representative_memory_id);
       CREATE INDEX idx_kg_triple_owner ON kg_triple(owner_id);
       CREATE INDEX idx_kg_triple_process ON kg_triple(process_id);`,
      'kg_triple 의 UNIQUE(subject, predicate, object)',
    ],
  ])('writes nothing to a DB that has only part of the schema (%s)', async (sql, missing) => {
    restore('created-by-1.22.0');
    const partial = new Database(dbPath);
    // DROP COLUMN 은 스키마 전체를 다시 읽어 vec0 트리거를 위해 sqlite-vec 이 실린 연결이어야 한다
    await configureSqliteSession(partial);
    partial.pragma('foreign_keys = OFF');
    const column = sql.match(/^column (\w+)\.(\w+)$/);
    if (column) {
      // 그 칸을 쓰는 색인을 먼저 지워야 DROP COLUMN 이 된다
      const [, table, name] = column;
      for (const index of partial.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql LIKE ?`).pluck().all(table, `%${name}%`) as string[]) {
        partial.exec(`DROP INDEX "${index}"`);
      }
      partial.exec(`ALTER TABLE "${table}" DROP COLUMN "${name}"`);
    } else {
      partial.exec(sql);
    }
    partial.close();
    const before = readFileSync(dbPath);

    const outcome = recordOldSchemaBaseline(dbPath, { apply: true });

    expect(outcome.status).toBe('not-applicable');
    const reasons = outcome.status === 'not-applicable' ? outcome.reasons.join(' ') : '';
    expect(reasons).toContain('일부만');
    expect(reasons).toContain(missing);
    expect(readFileSync(dbPath).equals(before)).toBe(true);
    expect(backups()).toEqual([]);
  });

  it.each(['created-by-1.23.0', 'created-by-2.3.10', 'fresh', 'checksum-on-2.0'])('writes nothing to another kind of DB (%s)', async (kind) => {
    if (kind === 'fresh') {
      await upgrade();
    } else if (kind === 'checksum-on-2.0') {
      restore('created-by-1.22.0');
      const db = new Database(dbPath);
      db.exec(`UPDATE memento_schema_version SET checksum = 'x' WHERE version = '2.0'`);
      db.close();
    } else {
      restore(kind);
    }
    const before = readFileSync(dbPath);

    expect(recordOldSchemaBaseline(dbPath, { apply: true })).toMatchObject({ status: 'not-applicable' });
    expect(readFileSync(dbPath).equals(before)).toBe(true);
    expect(backups()).toEqual([]);
  });

  it('leaves an empty file at 0 bytes with --apply', () => {
    writeFileSync(dbPath, '');

    expect(recordOldSchemaBaseline(dbPath, { apply: true })).toMatchObject({ status: 'not-applicable' });
    expect(statSync(dbPath).size).toBe(0);
    expect(backups()).toEqual([]);
  });

  it('leaves the main file of another kind of DB untouched with --apply when a killed writer left its -wal behind', () => {
    restore('created-by-2.3.10');
    // 쓰던 프로세스가 체크포인트 없이 죽어 -wal 이 남은 상태를 만든다
    const script = `const Database = (await import('better-sqlite3')).default; const db = new Database(process.env.DB_PATH);
      db.pragma('journal_mode = WAL'); db.pragma('wal_autocheckpoint = 0');
      db.exec("INSERT INTO memory_item (id, type, content, created_at) VALUES ('wal-only', 'semantic', 'x', '2026-01-01T00:00:00.000Z')");
      process.kill(process.pid, 'SIGKILL');`;
    spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, DB_PATH: dbPath }, timeout: 60_000 });
    expect(existsSync(`${dbPath}-wal`)).toBe(true);
    const before = readFileSync(dbPath);

    expect(recordOldSchemaBaseline(dbPath, { apply: true })).toMatchObject({ status: 'not-applicable' });
    expect(readFileSync(dbPath).equals(before)).toBe(true);
    expect(existsSync(`${dbPath}-wal`)).toBe(true);
    expect(backups()).toEqual([]);
  });

  it('makes the backup no more open than the DB, whatever the umask', () => {
    restore('created-by-1.22.0');
    chmodSync(dbPath, 0o600);
    const umask = process.umask(0o002);
    try {
      expect(recordOldSchemaBaseline(dbPath, { apply: true })).toMatchObject({ status: 'recorded' });
    } finally {
      process.umask(umask);
    }
    expect(backups()).toHaveLength(1);
    expect(statSync(join(dir, 'data', 'backups', backups()[0]!)).mode & 0o777).toBe(0o600);
  });

  it.skipIf(process.platform === 'win32')('makes a new backups folder no more open than the DB folder, whatever the umask', () => {
    restore('created-by-1.22.0');
    chmodSync(join(dir, 'data'), 0o750);
    const umask = process.umask(0o002);
    try {
      expect(recordOldSchemaBaseline(dbPath, { apply: true })).toMatchObject({ status: 'recorded' });
    } finally {
      process.umask(umask);
    }
    expect(statSync(join(dir, 'data', 'backups')).mode & 0o777).toBe(0o750);
  });

  it('puts the backup next to the real DB when the path is a symbolic link', () => {
    restore('created-by-1.22.0');
    const link = join(dir, 'link.db');
    symlinkSync(dbPath, link);

    expect(recordOldSchemaBaseline(link, { apply: true })).toMatchObject({ status: 'recorded' });
    expect(backups()).toHaveLength(1);
    expect(existsSync(join(dir, 'backups'))).toBe(false);
  });

  // SQLite 의 잠금은 같은 프로세스의 다른 연결에도 걸려, 따로 뜬 서버 대신 연결 하나로 잰다
  it('writes nothing while another connection (a server) has the DB open', () => {
    restore('created-by-1.22.0');
    const server = new Database(dbPath);
    try {
      server.pragma('journal_mode = WAL');
      server.prepare('SELECT COUNT(*) FROM memory_item').get();

      expect(recordOldSchemaBaseline(dbPath, { apply: true })).toMatchObject({ status: 'in-use' });
    } finally {
      server.close();
    }
    expect(versions(dbPath).map((v) => v.version)).toEqual(['2.0']);
    expect(backups()).toEqual([]);
  });

  it('writes nothing when the backup cannot be made', () => {
    restore('created-by-1.22.0');
    writeFileSync(join(dir, 'data', 'backups'), 'not a directory');

    expect(recordOldSchemaBaseline(dbPath, { apply: true })).toMatchObject({ status: 'backup-failed' });
    expect(versions(dbPath).map((v) => v.version)).toEqual(['2.0']);
  });

  it('removes the half-written backup when the backup runs out of room', () => {
    restore('created-by-1.22.0');
    // ulimit -f 로 파일 크기를 막아 VACUUM INTO 가 중간에 실패하게 한다
    const result = spawnSync('sh', ['-c', `ulimit -f 8; exec "${process.execPath}" --import "${TSX}" "${SCRIPT}" "${dbPath}" --apply`], {
      encoding: 'utf8',
      timeout: 120_000,
    });

    expect(result.status).toBe(3);
    expect(versions(dbPath).map((v) => v.version)).toEqual(['2.0']);
    expect(backups()).toEqual([]);
  });

  it('rolls back and reports the backup when the records cannot be written (read-only DB file)', () => {
    restore('created-by-1.22.0');
    chmodSync(dbPath, 0o444);

    const outcome = recordOldSchemaBaseline(dbPath, { apply: true });

    expect(outcome).toMatchObject({ status: 'write-failed' });
    expect(versions(dbPath).map((v) => v.version)).toEqual(['2.0']);
    expect(backups()).toHaveLength(1);
  });

  it('exits 0 to check, 0 to apply, 1 when it no longer applies, 2 without a path, and 4 for a file that is not a DB', () => {
    restore('created-by-1.22.0');
    const run = (...args: string[]) => spawnSync(process.execPath, ['--import', TSX, SCRIPT, ...args], { encoding: 'utf8', timeout: 120_000 });

    expect(run(dbPath).status).toBe(0);
    expect(versions(dbPath).map((v) => v.version)).toEqual(['2.0']);
    expect(run(dbPath, '--apply').status).toBe(0);
    expect(recordedVersions()).toEqual(CONTAINED_VERSIONS);
    expect(run(dbPath, '--apply').status).toBe(1);
    expect(run().status).toBe(2);
    const notDb = join(dir, 'data', 'not-a-db.db');
    writeFileSync(notDb, 'not a database');
    expect(run(notDb, '--apply').status).toBe(4);
  });

  it('keeps every core_memory INSERT supplying version, so the 010 column default is never used', () => {
    const offenders: string[] = [];
    const roots = ['packages/memento-core/src', 'packages/memento-server/src'];
    const walk = (d: string): string[] =>
      readdirSync(d, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? (['__tests__', 'test', 'migrations'].includes(e.name) ? [] : walk(join(d, e.name))) : [join(d, e.name)],
      );
    for (const file of roots.flatMap((r) => walk(join(import.meta.dirname, '..', r))).filter((f) => f.endsWith('.ts') && !f.includes('.spec.'))) {
      for (const m of readFileSync(file, 'utf8').matchAll(/INSERT\s+(?:OR\s+\w+\s+)?INTO\s+core_memory\s*\(([^)]*)\)/gi)) {
        if (!m[1]!.includes('version')) offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });
});
