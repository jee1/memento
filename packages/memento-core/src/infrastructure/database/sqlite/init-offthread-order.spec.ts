import Database from 'better-sqlite3';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const preflight = vi.hoisted(() => ({
  settle: null as null | { resolve: () => void; reject: (error: Error) => void },
}));

vi.mock('./db-integrity-preflight.js', () => ({
  runDatabaseIntegrityPreflight: vi.fn(),
  runDatabaseIntegrityPreflightOffThread: vi.fn(
    () => new Promise<void>((resolve, reject) => { preflight.settle = { resolve, reject }; })
  ),
}));

const { initializeDatabase } = await import('./init.js');

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('initializeDatabase with off-thread integrity preflight (#1913)', () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    preflight.settle = null;
    dir = mkdtempSync(join(tmpdir(), 'memento-init-order-'));
    dbPath = join(dir, 'memory.db');
    const seed = new Database(dbPath);
    seed.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY, value TEXT)');
    seed.pragma('wal_checkpoint(TRUNCATE)');
    seed.close();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('does not open or migrate the DB while the check is pending, and does after it passes', async () => {
    const before = readFileSync(dbPath);
    const pending = initializeDatabase(dbPath, { integrityPreflight: 'off-thread' });
    let settled = false;
    void pending.then(() => { settled = true; }, () => { settled = true; });

    await tick(100);

    expect(preflight.settle).not.toBeNull();
    expect(settled).toBe(false);
    expect(readFileSync(dbPath).equals(before)).toBe(true);
    expect(existsSync(`${dbPath}-wal`)).toBe(false);
    expect(existsSync(`${dbPath}-shm`)).toBe(false);

    preflight.settle?.resolve();
    const opened = await pending;
    try {
      const tables = opened.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>;
      expect(tables.map((t) => t.name)).toEqual(expect.arrayContaining(['sample', 'memory_item']));
    } finally {
      opened.close();
    }
  });

  it('never opens the DB when the check fails', async () => {
    const before = readFileSync(dbPath);
    const pending = initializeDatabase(dbPath, { integrityPreflight: 'off-thread' });
    const rejection = expect(pending).rejects.toThrow('preflight failed');

    await tick(50);
    preflight.settle?.reject(new Error('preflight failed'));
    await rejection;

    expect(readFileSync(dbPath).equals(before)).toBe(true);
    expect(existsSync(`${dbPath}-wal`)).toBe(false);
    expect(existsSync(`${dbPath}-shm`)).toBe(false);
  });
});
