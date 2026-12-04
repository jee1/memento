/**
 * Migration: 074 — supersede event action 'kept' (#1943)
 * Version: 74.0
 *
 * 포인터가 살아 있는데 다시 판정해 보니 숨기면 안 된다고 나온 쌍(복원 검토)을 사람이 보고
 * 「확인함, 숨김 유지」로 처리한 사건을 남긴다. action CHECK 를 바꾸려면 표를 다시 만들어야 해서 행을 그대로 옮긴다.
 * 되돌리지 않는다: down 은 버전 행만 지운다(kept 사건이 남아 옛 CHECK 로 되돌릴 수 없다).
 */

import type Database from 'better-sqlite3';
import type { Migration } from '../types.js';

function tableSql(db: Database.Database): string | undefined {
  return (
    db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memory_supersede_event'`).get() as
      | { sql: string }
      | undefined
  )?.sql;
}

export class SupersedeEventKeptMigration implements Migration {
  version = '74.0';
  name = 'supersede-event-kept';
  description = "Allow action 'kept' on memory_supersede_event (#1943)";

  async validateBefore(db: Database.Database): Promise<void> {
    if (!tableSql(db)) {
      throw new Error('Migration 074 requires memory_supersede_event');
    }
  }

  async up(db: Database.Database): Promise<void> {
    if (tableSql(db)?.includes("'kept'")) {
      return;
    }
    db.transaction(() => {
      db.exec(`
        CREATE TABLE memory_supersede_event_new (
          id                 TEXT PRIMARY KEY,
          action             TEXT NOT NULL CHECK (action IN ('applied', 'restored', 'dismissed', 'kept')),
          old_memory_id      TEXT NOT NULL,
          new_memory_id      TEXT NOT NULL,
          candidate_id       TEXT,
          actor              TEXT NOT NULL,
          reason             TEXT,
          old_content_sha256 TEXT NOT NULL,
          new_content_sha256 TEXT,
          created_at         TEXT NOT NULL
        );
        INSERT INTO memory_supersede_event_new
          SELECT id, action, old_memory_id, new_memory_id, candidate_id, actor, reason,
                 old_content_sha256, new_content_sha256, created_at
          FROM memory_supersede_event;
        DROP TABLE memory_supersede_event;
        ALTER TABLE memory_supersede_event_new RENAME TO memory_supersede_event;
        CREATE INDEX IF NOT EXISTS idx_memory_supersede_event_old
          ON memory_supersede_event(old_memory_id);
      `);
    })();
  }

  async down(db: Database.Database): Promise<void> {
    const ver = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='memento_schema_version'`)
      .get();
    if (ver) {
      db.prepare('DELETE FROM memento_schema_version WHERE version = ?').run('74.0');
    }
  }

  async validateAfter(db: Database.Database): Promise<void> {
    if (!tableSql(db)?.includes("'kept'")) {
      throw new Error("Migration 074 did not add action 'kept'");
    }
  }
}

export default SupersedeEventKeptMigration;
