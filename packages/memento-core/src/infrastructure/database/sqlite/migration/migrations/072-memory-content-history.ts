/**
 * Migration: 072 — memory_content_history (#1923)
 * Version: 72.0
 *
 * 자동 병합(remember incremental)이 덮어쓰는 옛 본문을 지우지 않고 남기는 표다.
 * 행 하나는 한 번의 덮어쓰기이고, memory_item 이 지워지면 함께 지워진다.
 * 새 본문은 memory_item 에 있어 해시만 둔다. 덮인 행의 나머지 칸(출처, 공개 범위, record 등)은 row_snapshot 에 JSON 으로 둔다.
 * 기억을 잊어(is_deleted=1) 지우면 그 기억의 이력도 함께 지운다(옛 본문이 남지 않게).
 */

import type Database from 'better-sqlite3';
import type { Migration } from '../types.js';

export function memoryContentHistoryDdl(): string {
  return `
    CREATE TABLE IF NOT EXISTS memory_content_history (
      id                         TEXT PRIMARY KEY,
      memory_id                  TEXT NOT NULL,
      reason                     TEXT NOT NULL CHECK (reason IN ('near_duplicate_merge')),
      content                    TEXT NOT NULL,
      content_sha256             TEXT NOT NULL,
      tags                       TEXT,
      importance                 REAL,
      num_times                  INTEGER,
      replaced_by_content_sha256 TEXT NOT NULL,
      fact_containment           REAL,
      word_containment           REAL,
      row_snapshot               TEXT,
      created_at                 TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      FOREIGN KEY (memory_id) REFERENCES memory_item(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_memory_content_history_memory
      ON memory_content_history(memory_id, created_at);
    CREATE TRIGGER IF NOT EXISTS trg_memory_content_history_purge
      AFTER UPDATE OF is_deleted ON memory_item
      WHEN NEW.is_deleted = 1 AND COALESCE(OLD.is_deleted, 0) = 0
    BEGIN
      DELETE FROM memory_content_history WHERE memory_id = NEW.id;
    END;
  `;
}

export class MemoryContentHistoryMigration implements Migration {
  version = '72.0';
  name = 'memory-content-history';
  description = 'Create memory_content_history: keeps the old text an automatic merge overwrites (#1923)';

  async validateBefore(_db: Database.Database): Promise<void> {}

  async up(db: Database.Database): Promise<void> {
    db.exec(memoryContentHistoryDdl());
  }

  async down(db: Database.Database): Promise<void> {
    db.exec('DROP TRIGGER IF EXISTS trg_memory_content_history_purge; DROP INDEX IF EXISTS idx_memory_content_history_memory; DROP TABLE IF EXISTS memory_content_history;');
    const ver = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='memento_schema_version'`)
      .get();
    if (ver) {
      db.prepare(`DELETE FROM memento_schema_version WHERE version = ?`).run(this.version);
    }
  }

  async validateAfter(db: Database.Database): Promise<void> {
    const t = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='memory_content_history'`).get();
    if (!t) throw new Error('memory_content_history table was not created');
  }
}

export default MemoryContentHistoryMigration;
