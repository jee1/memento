import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDatabase, initializeDatabase } from './init.js';
import { openReadonlyDatabase } from './open-readonly.js';

const dirs: string[] = [];
const dbPathInTempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'memento-open-readonly-'));
  dirs.push(dir);
  return join(dir, 'm.db');
};
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

describe('openReadonlyDatabase (#1874)', () => {
  it('reads a current DB that a writer holds open, and rejects writes', async () => {
    const dbPath = dbPathInTempDir();
    const writer = await initializeDatabase(dbPath);
    writer.exec('CREATE TABLE probe_1874 (n INTEGER); INSERT INTO probe_1874 VALUES (1)');

    const reader = await openReadonlyDatabase(dbPath);

    expect(reader.prepare('SELECT n FROM probe_1874').get()).toEqual({ n: 1 });
    expect(() => reader.prepare('DELETE FROM probe_1874').run()).toThrow(/readonly/);
    reader.close();
    closeDatabase(writer);
  });

  it('does not create a missing DB', async () => {
    const dbPath = dbPathInTempDir();

    await expect(openReadonlyDatabase(dbPath)).rejects.toThrow('DB 파일이 없습니다');
    expect(existsSync(dbPath)).toBe(false);
  });

  it('explains a database without the schema version table instead of failing on a write', async () => {
    const dbPath = dbPathInTempDir();
    writeFileSync(dbPath, '');

    await expect(openReadonlyDatabase(dbPath)).rejects.toThrow('스키마 버전 테이블이 없습니다');
  });

  it('reports a file that is not a database as that, not as a pending migration', async () => {
    const dbPath = dbPathInTempDir();
    writeFileSync(dbPath, 'not a database '.repeat(100));

    await expect(openReadonlyDatabase(dbPath)).rejects.toThrow('file is not a database');
  });
});
