import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BackupManager } from './backup-manager.js';
import { MigrationRunner } from './migration-runner.js';
import type { Migration } from './types.js';

const fail = async () => {
  throw new Error('boom');
};
const migration = (overrides: Partial<Migration> = {}): Migration => ({
  version: '1.0',
  name: 'fake',
  description: 'fake',
  validateBefore: async () => {},
  up: async () => {},
  down: async () => {},
  validateAfter: async () => {},
  ...overrides,
});

describe('백업이 실패한 기동마다 쌓이지 않는다 (#1888)', () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'memento-backup-dedupe-'));
    dbPath = join(dir, 'm.db');
    const db = new Database(dbPath);
    db.pragma('journal_mode = WAL');
    db.exec(`CREATE TABLE memento_schema_version (version TEXT PRIMARY KEY, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      migration_name TEXT NOT NULL, checksum TEXT, applied_by TEXT, description TEXT);
      CREATE TABLE data (n INTEGER)`);
    db.close();
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  async function boot(overrides: Partial<Migration>) {
    await delay(2); // 백업 파일 이름은 ms 단위 시각이다
    const db = new Database(dbPath);
    try {
      return await new MigrationRunner(db).runMigrations([migration(overrides)], {
        createBackup: true,
        autoRollback: true,
        validate: true,
      });
    } finally {
      db.close();
    }
  }

  const backups = () => readdirSync(join(dir, 'backups')).filter((name) => name.endsWith('.db')).sort();
  const write = () => {
    const db = new Database(dbPath);
    db.exec('INSERT INTO data VALUES (1)');
    db.close();
  };

  it.each([{ up: fail }, { validateBefore: fail }])('keeps one verified backup over three failed boots: %o', async (overrides) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      expect((await boot(overrides))[0]!.success).toBe(false);
    }

    expect(backups()).toHaveLength(1);
    const copy = new Database(join(dir, 'backups', backups()[0]!), { readonly: true });
    expect(copy.pragma('integrity_check', { simple: true })).toBe('ok');
    copy.close();
  });

  it('keeps the backup of the earlier content when the DB changed between boots', async () => {
    await boot({ up: fail });
    write();
    await boot({ up: fail });
    expect(backups()).toHaveLength(2);

    await boot({ up: fail });
    expect(backups()).toHaveLength(2);
  });

  it('leaves one or two copies of the pre-migration DB when two boots run at once', async () => {
    write();

    await Promise.all([boot({ up: fail }), boot({ up: fail })]);

    // 잠금 경합으로 정리를 건너뛰면 둘, 아니면 하나다.
    expect([1, 2]).toContain(backups().length);
    for (const name of backups()) {
      const copy = new Database(join(dir, 'backups', name), { readonly: true });
      expect(copy.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(copy.prepare('SELECT n FROM data').pluck().all()).toEqual([1]);
      expect(copy.prepare('SELECT COUNT(*) FROM memento_schema_version').pluck().get()).toBe(0);
      copy.close();
    }
  });

  it('skips the cleanup at once while another connection holds the write lock', async () => {
    const db = new Database(dbPath);
    const holder = new Database(dbPath);
    try {
      db.pragma('busy_timeout = 5000');
      const manager = new BackupManager(join(dir, 'backups'));
      await manager.createBackup(db, '1.0');
      await delay(2);
      const newer = await manager.createBackup(db, '1.0');
      holder.exec('BEGIN IMMEDIATE');

      const started = Date.now();
      // 정리만 잰다. 전체 기동은 마이그레이션 잠금도 기다린다.
      (new MigrationRunner(db) as unknown as { removeRepeatedBackups(backup: typeof newer): void }).removeRepeatedBackups(newer);

      expect(Date.now() - started).toBeLessThan(1000);
      expect(backups()).toHaveLength(2);
      expect(db.pragma('busy_timeout', { simple: true })).toBe(5000);
    } finally {
      holder.close();
      db.close();
    }
  });

  it('keeps the backup of a boot that is still migrating', async () => {
    let held: string | undefined;
    let stillThere = false;
    await boot({
      up: async () => {
        held = backups()[0];
        await boot({ up: fail });
        stillThere = backups().includes(held!);
        await fail();
      },
    });

    // 롤백까지 실패하면 로그가 이 경로로 수동 복구를 안내한다.
    expect(stillThere).toBe(true);
  }, 180_000);

  it('compares at most five older copies in one boot', async () => {
    await boot({ up: fail });
    const first = join(dir, 'backups', backups()[0]!);
    for (let hours = 1; hours <= 7; hours++) {
      const stamp = new Date(Date.now() - hours * 3_600_000).toISOString().replace(/[:.]/g, '-');
      copyFileSync(first, join(dir, 'backups', `memory-backup-1.0-${stamp}.db`));
    }

    await boot({ up: fail });

    // 옛 것 8개 중 새것부터 5개를 지우고 3개와 새 백업이 남는다.
    expect(backups()).toHaveLength(4);
  });

  it('never removes operator backups or other versions', async () => {
    await boot({ up: fail });
    const first = join(dir, 'backups', backups()[0]!);
    copyFileSync(first, join(dir, 'backups', 'memory-backup-2020-01-01T00-00-00-000Z.db'));
    // 보존 정리(30일)에 걸리지 않게 하루 전 시각으로 만든다.
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().replace(/[:.]/g, '-');
    copyFileSync(first, join(dir, 'backups', `memory-backup-0.9-${yesterday}.db`));

    await boot({ up: fail });

    expect(backups()).toHaveLength(3);
    expect(backups()).toContain('memory-backup-2020-01-01T00-00-00-000Z.db');
  });

  it('keeps only the newer copy when the unchanged DB upgrades later', async () => {
    await boot({ up: fail });
    const [kept] = backups();
    expect((await boot({}))[0]!.success).toBe(true);
    expect(backups()).toHaveLength(1);
    // 새 이름이 남아야 30일 보존 기간이 다시 시작된다.
    expect(backups()[0]! > kept!).toBe(true);
  });

  it('keeps one backup when boots are killed during the migration', async () => {
    const counts: number[] = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      // 죽는 프로세스는 실행 뒤 코드를 돌리지 못한다. 마이그레이션 안에서 센다.
      await boot({ up: async () => { counts.push(backups().length); await fail(); } });
    }
    expect(counts).toEqual([1, 1, 1]);
  });
});
