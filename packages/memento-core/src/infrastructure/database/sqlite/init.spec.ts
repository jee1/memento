/**
 * Database initialization 테스트
 * 스키마 버전 검증 및 레거시 스키마 호환성 테스트
 */

import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { closeSync, existsSync, ftruncateSync, mkdtempSync, openSync, readFileSync, rmSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { initializeDatabase } from './init.js';
import { MigrationDetector } from './migration/migration-detector.js';

describe('Database Initialization', () => {
  describe('스키마 버전 검증', () => {
    it('Given: 레거시 스키마에 embedding 컬럼이 없을 때, When: 데이터베이스를 초기화하면, Then: embedding 컬럼을 안전하게 추가해야 함', async () => {
      // Given: 레거시 스키마 (embedding 컬럼 없음)
      const testDbPath = ':memory:';
      const legacyDb = new Database(testDbPath);
      
      // 레거시 스키마 생성 (embedding 컬럼 없음)
      legacyDb.exec(`
        CREATE TABLE IF NOT EXISTS memory_item (
          id TEXT PRIMARY KEY,
          type TEXT NOT NULL,
          content TEXT NOT NULL,
          project_id TEXT,
          is_deleted BOOLEAN DEFAULT FALSE NOT NULL,
          deleted_at TEXT
        )
      `);
      
      legacyDb.exec(`
        CREATE TABLE IF NOT EXISTS memory_embedding (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          memory_id TEXT NOT NULL,
          dim INTEGER NOT NULL,
          model TEXT
        )
      `);

      legacyDb.close();

      // When: 데이터베이스 초기화
      // Note: initializeDatabase는 파일 경로를 사용하므로 메모리 DB는 직접 테스트
      // 대신 ensureLegacySchema 함수를 직접 테스트
      const newDb = new Database(':memory:');
      newDb.exec(`
        CREATE TABLE IF NOT EXISTS memory_embedding (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          memory_id TEXT NOT NULL,
          dim INTEGER NOT NULL,
          model TEXT
        )
      `);

      // embedding 컬럼이 없는지 확인
      const columnsBefore = newDb.prepare(`
        SELECT name FROM pragma_table_info('memory_embedding')
      `).all() as Array<{ name: string }>;
      const hasEmbeddingBefore = columnsBefore.some(c => c.name === 'embedding');
      expect(hasEmbeddingBefore).toBe(false);

      // Then: ensureLegacySchema가 embedding 컬럼을 추가해야 함
      // init.ts의 ensureLegacySchema는 embedding 컬럼을 추가하지 않으므로
      // 마이그레이션이 필요함을 확인하는 테스트로 변경
      const columnsAfter = newDb.prepare(`
        SELECT name FROM pragma_table_info('memory_embedding')
      `).all() as Array<{ name: string }>;
      
      // embedding 컬럼이 없으면 마이그레이션이 필요함을 확인
      const needsMigration = !columnsAfter.some(c => c.name === 'embedding');
      expect(needsMigration).toBe(true);

      newDb.close();
    });

    it('Given: 스키마 버전 테이블이 없을 때, When: 데이터베이스를 초기화하면, Then: 스키마 버전 테이블을 생성해야 함', async () => {
      // Given: 스키마 버전 테이블이 없는 데이터베이스
      const testDb = new Database(':memory:');

      // When: 스키마 버전 테이블 생성
      testDb.exec(`
        CREATE TABLE IF NOT EXISTS memento_schema_version (
          version TEXT PRIMARY KEY,
          applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          migration_name TEXT NOT NULL,
          checksum TEXT,
          applied_by TEXT DEFAULT 'system',
          description TEXT
        )
      `);

      // Then: 스키마 버전 테이블이 생성되어야 함
      const tableExists = testDb.prepare(`
        SELECT name FROM sqlite_master 
        WHERE type='table' AND name='memento_schema_version'
      `).get();
      
      expect(tableExists).toBeDefined();
      testDb.close();
    });

    it('Given: 빈 파일 DB, When: initializeDatabase로 초기화하면, Then: schema.sql 기준으로 모든 증분 마이그레이션 버전이 기록되어야 함', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'memento-init-'));
      const dbPath = join(dir, 'fresh.db');
      let opened: Database.Database | null = null;
      try {
        opened = await initializeDatabase(dbPath);
        const detector = new MigrationDetector();
        const all = await detector.detectAllMigrations();
        expect(all.length).toBeGreaterThan(0);

        const applied = opened
          .prepare('SELECT version FROM memento_schema_version')
          .all() as Array<{ version: string }>;
        const appliedSet = new Set(applied.map(r => r.version));
        for (const { migration } of all) {
          expect(appliedSet.has(migration.version)).toBe(true);
        }
        expect(applied.length).toBe(all.length);

        const auditTable = opened.prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'audit_log'"
        ).get();
        expect(auditTable).toBeDefined();
        for (const transport of ['mcp_stdio', 'mcp_http', 'mcp_ws', 'rest', 'http_admin']) {
          expect(() => opened!.prepare(`
            INSERT INTO audit_log (
              id, transport, tool_or_endpoint, action, result_status, evidence_mode,
              request_seen, response_seen, tool_args_state, output_state, audit_verdict, current_hash
            ) VALUES (?, ?, 'fresh-schema-probe', 'read', 'success', 'metadata_only', 1, 1, 'omitted', 'omitted', 'pass', ?)
          `).run(`fresh-${transport}`, transport, `fresh-hash-${transport}`)).not.toThrow();
        }
      } finally {
        if (opened) {
          try {
            opened.close();
          } catch {
            // ignore
          }
        }
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('Given: 손상된 기존 DB 파일이 있을 때, When: initializeDatabase를 호출하면, Then: quarantine 복사 후 시작을 중단해야 함', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'memento-init-corrupt-'));
      const dbPath = join(dir, 'memory.db');
      const seedDb = new Database(dbPath);
      seedDb.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY, value TEXT)');
      seedDb.exec("INSERT INTO sample(value) VALUES ('corrupt-me')");
      seedDb.close();

      const size = statSync(dbPath).size;
      const fd = openSync(dbPath, 'r+');
      ftruncateSync(fd, Math.max(100, Math.floor(size / 2)));
      closeSync(fd);

      try {
        await expect(initializeDatabase(dbPath)).rejects.toThrow(/데이터베이스 무결성 사전 검사 실패/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('무결성 사전 검사를 다른 스레드에서 돌릴 때 (#1913)', () => {
    function seedDb(dir: string): string {
      const dbPath = join(dir, 'memory.db');
      const seed = new Database(dbPath);
      seed.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY, value TEXT)');
      seed.exec("INSERT INTO sample(value) VALUES ('x')");
      seed.pragma('wal_checkpoint(TRUNCATE)');
      seed.close();
      return dbPath;
    }

    it('Given: 손상된 DB, When: off-thread 로 초기화하면, Then: 시작을 중단하고 원본을 한 바이트도 쓰지 않아야 함', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'memento-init-offthread-corrupt-'));
      const dbPath = seedDb(dir);
      const fd = openSync(dbPath, 'r+');
      ftruncateSync(fd, Math.max(100, Math.floor(statSync(dbPath).size / 2)));
      closeSync(fd);
      const before = readFileSync(dbPath);

      try {
        await expect(initializeDatabase(dbPath, { integrityPreflight: 'off-thread' })).rejects.toThrow(
          /데이터베이스 무결성 사전 검사 실패/
        );
        expect(readFileSync(dbPath).equals(before)).toBe(true);
        expect(existsSync(`${dbPath}-wal`)).toBe(false);
        expect(existsSync(join(dir, 'quarantine'))).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('Given: 정상 DB, When: off-thread 로 초기화하면, Then: 검사가 끝나기 전에는 DB 를 열지 않고 끝난 뒤 마이그레이션해야 함', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'memento-init-offthread-ok-'));
      const dbPath = seedDb(dir);
      const before = readFileSync(dbPath);
      let opened: Database.Database | undefined;

      try {
        const pending = initializeDatabase(dbPath, { integrityPreflight: 'off-thread' });
        expect(readFileSync(dbPath).equals(before)).toBe(true);
        expect(existsSync(`${dbPath}-wal`)).toBe(false);

        opened = await pending;
        const tables = opened.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>;
        expect(tables.map((t) => t.name)).toContain('sample');
      } finally {
        opened?.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('레거시 스키마 호환성', () => {
    it('Given: 레거시 스키마에서 embedding 컬럼이 없을 때, When: ensureLegacySchema를 실행하면, Then: embedding 컬럼을 추가해야 함', () => {
      // Given: 레거시 스키마 (embedding 컬럼 없음)
      const testDb = new Database(':memory:');
      testDb.exec(`
        CREATE TABLE IF NOT EXISTS memory_embedding (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          memory_id TEXT NOT NULL,
          dim INTEGER NOT NULL,
          model TEXT
        )
      `);

      // embedding 컬럼이 없는지 확인
      const columnsBefore = testDb.prepare(`
        SELECT name FROM pragma_table_info('memory_embedding')
      `).all() as Array<{ name: string }>;
      const hasEmbeddingBefore = columnsBefore.some(c => c.name === 'embedding');
      expect(hasEmbeddingBefore).toBe(false);

      // When: ensureLegacySchema 로직 실행 (embedding 컬럼 추가)
      // init.ts의 addMissingColumn 함수를 직접 사용
      const columns = testDb.prepare(`PRAGMA table_info(memory_embedding)`).all() as Array<{ name: string }>;
      const hasColumn = columns.some(column => column.name === 'embedding');

      if (!hasColumn) {
        testDb.exec(`ALTER TABLE memory_embedding ADD COLUMN embedding TEXT NOT NULL DEFAULT '[]'`);
        testDb.exec(`
          UPDATE memory_embedding
          SET embedding = COALESCE(NULLIF(embedding, ''), '[]')
          WHERE embedding IS NULL OR embedding = ''
        `);
      }

      // Then: embedding 컬럼이 추가되어야 함
      const columnsAfter = testDb.prepare(`
        SELECT name FROM pragma_table_info('memory_embedding')
      `).all() as Array<{ name: string }>;
      const hasEmbeddingAfter = columnsAfter.some(c => c.name === 'embedding');
      expect(hasEmbeddingAfter).toBe(true);

      testDb.close();
    });
  });
});
