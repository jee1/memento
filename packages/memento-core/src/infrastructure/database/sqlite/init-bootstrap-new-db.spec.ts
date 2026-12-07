/**
 * #1976 — 새 DB 의 schema.sql 표와 버전 기록은 함께 생기거나 함께 없다.
 * 표만 있고 기록이 없는 DB 는 다른 프로세스나 다음 기동이 기존 DB 로 여겨 002 부터 다시 돌리다 duplicate column 으로 죽는다.
 */
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDatabase, initializeDatabase } from './init.js';
import { SchemaVersionManager } from './migration/schema-version-manager.js';

describe('fresh DB bootstrap commits schema and baseline together (#1976)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'memento-1976-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('leaves no schema.sql tables when the baseline fails, so the next start boots', async () => {
    const path = join(dir, 'memory.db');
    vi.spyOn(SchemaVersionManager.prototype, 'recordVersion').mockRejectedValueOnce(new Error('stopped mid-bootstrap'));

    await expect(initializeDatabase(path)).rejects.toThrow('stopped mid-bootstrap');

    const peek = new Database(path, { readonly: true });
    try {
      expect(peek.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='memory_item'`).get()).toBeUndefined();
    } finally {
      peek.close();
    }

    vi.restoreAllMocks();
    closeDatabase(await initializeDatabase(path));
  });
});
