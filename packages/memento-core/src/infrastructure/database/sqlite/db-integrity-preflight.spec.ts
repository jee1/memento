import Database from 'better-sqlite3';
import { chmodSync, closeSync, existsSync, ftruncateSync, mkdtempSync, openSync, readdirSync, rmSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { logger } from '../../../shared/utils/logger.js';
import {
  DEFAULT_PRECHECK_TIMEOUT_MS,
  resolvePrecheckTimeoutMs,
  runDatabaseIntegrityPreflight,
  runDatabaseIntegrityPreflightOffThread,
} from './db-integrity-preflight.js';

function createDbPath(prefix: string): { dir: string; dbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, dbPath: join(dir, 'memory.db') };
}

describe('runDatabaseIntegrityPreflight', () => {
  const cleanupDirs: string[] = [];

  afterEach(() => {
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('passes without creating quarantine for a healthy database file', () => {
    const { dir, dbPath } = createDbPath('memento-preflight-ok-');
    cleanupDirs.push(dir);

    const db = new Database(dbPath);
    db.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY, value TEXT)');
    db.exec("INSERT INTO sample(value) VALUES ('ok')");
    db.close();

    const quarantinePath = join(dir, 'quarantine', 'memory-corrupt-2026-04-22T00-00-00-000Z.db');
    expect(() => runDatabaseIntegrityPreflight(dbPath, new Date('2026-04-22T00:00:00.000Z'))).not.toThrow();
    expect(existsSync(quarantinePath)).toBe(false);
  });

  it('quarantines and aborts startup for a corrupted database file', () => {
    const { dir, dbPath } = createDbPath('memento-preflight-bad-');
    cleanupDirs.push(dir);

    const db = new Database(dbPath);
    db.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY, value TEXT)');
    db.exec("INSERT INTO sample(value) VALUES ('broken')");
    db.close();

    const raw = new Database(dbPath);
    raw.pragma('wal_checkpoint(TRUNCATE)');
    raw.close();

    const size = statSync(dbPath).size;
    const fd = openSync(dbPath, 'r+');
    ftruncateSync(fd, Math.max(100, Math.floor(size / 2)));
    closeSync(fd);

    const now = new Date('2026-04-22T01:02:03.456Z');
    expect(() => runDatabaseIntegrityPreflight(dbPath, now)).toThrow(/데이터베이스 무결성 사전 검사 실패/);

    const quarantinePath = join(dir, 'quarantine', 'memory-corrupt-2026-04-22T01-02-03-456Z.db');
    expect(existsSync(quarantinePath)).toBe(true);
    expect(statSync(quarantinePath).size).toBeGreaterThan(0);
  });

  it.skipIf(process.platform === 'win32')('makes a new quarantine folder no more open than the DB folder, whatever the umask', () => {
    const { dir, dbPath } = createDbPath('memento-preflight-mode-');
    cleanupDirs.push(dir);
    const db = new Database(dbPath);
    db.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY, value TEXT)');
    db.exec("INSERT INTO sample(value) VALUES ('broken')");
    db.close();
    const fd = openSync(dbPath, 'r+');
    ftruncateSync(fd, Math.max(100, Math.floor(statSync(dbPath).size / 2)));
    closeSync(fd);
    chmodSync(dbPath, 0o600);
    chmodSync(dir, 0o750);

    const umask = process.umask(0o002);
    try {
      expect(() => runDatabaseIntegrityPreflight(dbPath, new Date('2026-04-22T01:02:03.456Z'))).toThrow(/데이터베이스 무결성 사전 검사 실패/);
    } finally {
      process.umask(umask);
    }

    expect(statSync(join(dir, 'quarantine')).mode & 0o777).toBe(0o750);
    expect(statSync(join(dir, 'quarantine', 'memory-corrupt-2026-04-22T01-02-03-456Z.db')).mode & 0o777).toBe(0o600);
  });

  it('reuses a recent quarantine snapshot instead of copying again during crash loops', () => {
    const { dir, dbPath } = createDbPath('memento-preflight-dedup-');
    cleanupDirs.push(dir);

    const db = new Database(dbPath);
    db.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY, value TEXT)');
    db.exec("INSERT INTO sample(value) VALUES ('broken')");
    db.close();

    const raw = new Database(dbPath);
    raw.pragma('wal_checkpoint(TRUNCATE)');
    raw.close();

    const size = statSync(dbPath).size;
    const fd = openSync(dbPath, 'r+');
    ftruncateSync(fd, Math.max(100, Math.floor(size / 2)));
    closeSync(fd);

    const firstAt = new Date('2026-04-22T01:02:03.456Z');
    expect(() => runDatabaseIntegrityPreflight(dbPath, firstAt)).toThrow(/데이터베이스 무결성 사전 검사 실패/);

    const quarantinePath = join(dir, 'quarantine', 'memory-corrupt-2026-04-22T01-02-03-456Z.db');
    expect(existsSync(quarantinePath)).toBe(true);

    const secondAt = new Date('2026-04-22T01:03:03.456Z');
    expect(() => runDatabaseIntegrityPreflight(dbPath, secondAt)).toThrow(/데이터베이스 무결성 사전 검사 실패/);

    const quarantineEntries = existsSync(join(dir, 'quarantine'))
      ? readdirSync(join(dir, 'quarantine'))
      : [];
    expect(quarantineEntries.length).toBe(1);
  });

  // #849: 기존 구현은 15분 창 안에서만 중복을 걸러, 재시도 간격이 그보다 길면
  // 같은 파일이 계속 새로 쌓였다. 실측(2026-09-05)에서 39개 중 고유 파일은 2종뿐이었다.
  it('reuses an identical quarantine snapshot even when the crash loop spans days', () => {
    const { dir, dbPath } = createDbPath('memento-preflight-dedup-longloop-');
    cleanupDirs.push(dir);

    const db = new Database(dbPath);
    db.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY, value TEXT)');
    db.exec("INSERT INTO sample(value) VALUES ('broken')");
    db.close();

    const raw = new Database(dbPath);
    raw.pragma('wal_checkpoint(TRUNCATE)');
    raw.close();

    const size = statSync(dbPath).size;
    const fd = openSync(dbPath, 'r+');
    ftruncateSync(fd, Math.max(100, Math.floor(size / 2)));
    closeSync(fd);

    // 15분 창을 한참 넘긴 간격으로 반복 구동한다.
    const attempts = [
      '2026-04-22T01:02:03.456Z',
      '2026-04-22T13:02:03.456Z',
      '2026-04-23T01:02:03.456Z',
      '2026-06-15T12:07:06.369Z',
    ];
    for (const at of attempts) {
      expect(() => runDatabaseIntegrityPreflight(dbPath, new Date(at)))
        .toThrow(/데이터베이스 무결성 사전 검사 실패/);
    }

    // 내용이 같으므로 스냅샷은 최초 1개만 남아야 한다.
    expect(readdirSync(join(dir, 'quarantine'))).toEqual([
      'memory-corrupt-2026-04-22T01-02-03-456Z.db',
    ]);
  });

  it('keeps quarantine snapshots bounded when the corruption content changes', () => {
    const { dir, dbPath } = createDbPath('memento-preflight-retention-');
    cleanupDirs.push(dir);

    // 매번 내용이 달라지는 손상을 만들어 중복 제거로는 막을 수 없는 상황을 만든다.
    for (let attempt = 0; attempt < 8; attempt++) {
      rmSync(dbPath, { force: true });
      const db = new Database(dbPath);
      db.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY, value TEXT)');
      for (let row = 0; row <= attempt; row++) {
        db.prepare('INSERT INTO sample(value) VALUES (?)').run(`broken-${attempt}-${row}`);
      }
      db.close();

      const checkpoint = new Database(dbPath);
      checkpoint.pragma('wal_checkpoint(TRUNCATE)');
      checkpoint.close();

      const size = statSync(dbPath).size;
      const fd = openSync(dbPath, 'r+');
      ftruncateSync(fd, Math.max(100, Math.floor(size / 2)) + attempt);
      closeSync(fd);

      const at = new Date(Date.parse('2026-04-22T00:00:00.000Z') + attempt * 24 * 60 * 60 * 1000);
      expect(() => runDatabaseIntegrityPreflight(dbPath, at))
        .toThrow(/데이터베이스 무결성 사전 검사 실패/);
    }

    // 보존 개수(5) 를 넘지 않고, 남은 것은 최신 5개여야 한다.
    const entries = readdirSync(join(dir, 'quarantine')).sort();
    expect(entries).toHaveLength(5);
    expect(entries[0]).toBe('memory-corrupt-2026-04-25T00-00-00-000Z.db');
    expect(entries[4]).toBe('memory-corrupt-2026-04-29T00-00-00-000Z.db');
  });

  it('fails fast without quarantine for a non-database access error', () => {
    const dir = mkdtempSync(join(tmpdir(), 'memento-preflight-access-'));
    cleanupDirs.push(dir);

    const dbPath = dir;
    const quarantinePath = join(dir, 'quarantine');

    expect(() => runDatabaseIntegrityPreflight(dbPath)).toThrow(/데이터베이스 사전 검사 실패/);
    expect(existsSync(quarantinePath)).toBe(false);
  });

  it('skips preflight for a missing database file', () => {
    const { dir, dbPath } = createDbPath('memento-preflight-missing-');
    cleanupDirs.push(dir);

    expect(() => runDatabaseIntegrityPreflight(dbPath)).not.toThrow();
  });

  it('skips preflight for in-memory and file URI databases', () => {
    expect(() => runDatabaseIntegrityPreflight(':memory:')).not.toThrow();
    expect(() => runDatabaseIntegrityPreflight('file:shared-memory?mode=memory&cache=shared')).not.toThrow();
  });
});

describe('runDatabaseIntegrityPreflightOffThread (#1913)', () => {
  const cleanupDirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function seed(prefix: string, { corrupt }: { corrupt: boolean }): { dir: string; dbPath: string } {
    const { dir, dbPath } = createDbPath(prefix);
    cleanupDirs.push(dir);
    const db = new Database(dbPath);
    db.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY, value TEXT)');
    db.exec("INSERT INTO sample(value) VALUES ('x')");
    db.pragma('wal_checkpoint(TRUNCATE)');
    db.close();
    if (corrupt) {
      const fd = openSync(dbPath, 'r+');
      ftruncateSync(fd, Math.max(100, Math.floor(statSync(dbPath).size / 2)));
      closeSync(fd);
    }
    return { dir, dbPath };
  }

  it('passes a healthy database through the worker and leaves the event loop free while it runs', async () => {
    const { dir, dbPath } = seed('memento-offthread-ok-', { corrupt: false });
    const warn = vi.spyOn(logger, 'warn');
    let ticks = 0;
    const timer = setInterval(() => { ticks += 1; }, 1);
    try {
      await expect(runDatabaseIntegrityPreflightOffThread(dbPath)).resolves.toBeUndefined();
    } finally {
      clearInterval(timer);
    }
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('quick_check worker failed'), expect.anything());
    expect(ticks).toBeGreaterThan(0);
    expect(existsSync(join(dir, 'quarantine'))).toBe(false);
  });

  it('quarantines and rejects a corrupted database exactly like the inline check, deciding in the worker', async () => {
    const { dir, dbPath } = seed('memento-offthread-bad-', { corrupt: true });
    const now = new Date('2026-12-03T00:00:00.000Z');
    const warn = vi.spyOn(logger, 'warn');

    await expect(runDatabaseIntegrityPreflightOffThread(dbPath, now)).rejects.toThrow(/데이터베이스 무결성 사전 검사 실패/);
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('worker failed'), expect.anything());

    expect(existsSync(join(dir, 'quarantine', 'memory-corrupt-2026-12-03T00-00-00-000Z.db'))).toBe(true);
  });

  it('does not treat a failed worker as a pass: the inline check decides', async () => {
    const healthy = seed('memento-offthread-workerfail-ok-', { corrupt: false });
    const broken = seed('memento-offthread-workerfail-bad-', { corrupt: true });
    const failingWorker = vi.fn().mockRejectedValue(new Error('worker crashed'));

    await expect(runDatabaseIntegrityPreflightOffThread(healthy.dbPath, new Date(), failingWorker)).resolves.toBeUndefined();
    await expect(runDatabaseIntegrityPreflightOffThread(broken.dbPath, new Date(), failingWorker)).rejects.toThrow(
      /데이터베이스 무결성 사전 검사 실패/
    );
    expect(failingWorker).toHaveBeenCalledTimes(2);
    expect(existsSync(join(broken.dir, 'quarantine'))).toBe(true);
  });

  it('does not accept a worker result that is not exactly "ok"', async () => {
    const { dir, dbPath } = seed('memento-offthread-notok-', { corrupt: true });

    await expect(
      runDatabaseIntegrityPreflightOffThread(dbPath, new Date(), async () => ({
        quick: { messages: ['*** in database main ***', 'ok'] },
        integrity: { messages: ['*** in database main ***'] },
      }))
    ).rejects.toThrow(/데이터베이스 무결성 사전 검사 실패/);
    expect(existsSync(join(dir, 'quarantine'))).toBe(true);
  });

  it('skips the worker for a missing file, in-memory and file URI databases', async () => {
    const { dir, dbPath } = createDbPath('memento-offthread-missing-');
    cleanupDirs.push(dir);
    const worker = vi.fn();

    await runDatabaseIntegrityPreflightOffThread(dbPath, new Date(), worker);
    await runDatabaseIntegrityPreflightOffThread(':memory:', new Date(), worker);
    await runDatabaseIntegrityPreflightOffThread('file:shared-memory?mode=memory&cache=shared', new Date(), worker);

    expect(worker).not.toHaveBeenCalled();
  });

  it('stops with an actionable error when the check does not finish in time, without re-checking inline', async () => {
    const { dir, dbPath } = seed('memento-offthread-timeout-', { corrupt: true });
    const started = Date.now();

    const failure = await runDatabaseIntegrityPreflightOffThread(dbPath, new Date(), undefined, 1).catch((error: Error) => error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain('1밀리초 안에 끝나지 않아');
    expect((failure as Error).message).toContain(`sqlite3 "${dbPath}" "PRAGMA quick_check;"`);
    expect((failure as Error).message).toContain('MEMENTO_DB_PRECHECK_TIMEOUT_MS');
    // 손상 DB 인데도 격리 사본이 없다: 동기 재검사로 넘어가지 않았다
    expect(existsSync(join(dir, 'quarantine'))).toBe(false);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('reads the time limit from MEMENTO_DB_PRECHECK_TIMEOUT_MS and falls back to the default', () => {
    expect(resolvePrecheckTimeoutMs('120000')).toBe(120_000);
    expect(resolvePrecheckTimeoutMs('99999999999')).toBe(2_147_483_647);
    for (const raw of [undefined, '', '0', '-5', '1.5', 'abc']) {
      expect(resolvePrecheckTimeoutMs(raw), String(raw)).toBe(DEFAULT_PRECHECK_TIMEOUT_MS);
    }
  });
});
