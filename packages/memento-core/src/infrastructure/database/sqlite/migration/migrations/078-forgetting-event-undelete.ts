/**
 * Migration: 078 — forgetting event action 'undelete' (#2004)
 * Version: 78.0
 *
 * 관리자가 유예 중인 소프트 삭제 기억을 되살린 사건을 망각 이벤트에 남긴다. 없으면 감사 로그에는 soft 만 남아
 * 기억이 왜 다시 살아 있는지 알 수 없다. action CHECK 를 바꾸려면 표를 다시 만들어야 해서 행을 그대로 옮긴다.
 * 되돌리지 않는다: down 은 버전 행만 지운다(undelete 사건이 남아 옛 CHECK 로 되돌릴 수 없다).
 */

import type Database from 'better-sqlite3';
import type { Migration } from '../types.js';

function tableSql(db: Database.Database): string | undefined {
  return (
    db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memory_forgetting_event'`).get() as
      | { sql: string }
      | undefined
  )?.sql;
}

export class ForgettingEventUndeleteMigration implements Migration {
  version = '78.0';
  name = 'forgetting-event-undelete';
  description = "Allow action 'undelete' on memory_forgetting_event (#2004)";

  async validateBefore(db: Database.Database): Promise<void> {
    if (!tableSql(db)) {
      throw new Error('Migration 078 requires memory_forgetting_event');
    }
  }

  async up(db: Database.Database): Promise<void> {
    if (tableSql(db)?.includes("'undelete'")) {
      return;
    }
    db.transaction(() => {
      db.exec(`
        CREATE TABLE memory_forgetting_event_new (
          id TEXT PRIMARY KEY,
          memory_id TEXT NOT NULL,
          action TEXT NOT NULL CHECK (action IN ('soft', 'hard', 'review', 'undelete')),
          reason TEXT NOT NULL,
          policy TEXT NOT NULL,
          forget_score REAL,
          ttl_days INTEGER,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          metadata_json TEXT
        );
        INSERT INTO memory_forgetting_event_new
          SELECT id, memory_id, action, reason, policy, forget_score, ttl_days, created_at, metadata_json
          FROM memory_forgetting_event;
        DROP TABLE memory_forgetting_event;
        ALTER TABLE memory_forgetting_event_new RENAME TO memory_forgetting_event;
        CREATE INDEX IF NOT EXISTS idx_memory_forgetting_event_memory_id ON memory_forgetting_event(memory_id);
        CREATE INDEX IF NOT EXISTS idx_memory_forgetting_event_action ON memory_forgetting_event(action);
        CREATE INDEX IF NOT EXISTS idx_memory_forgetting_event_created_at ON memory_forgetting_event(created_at);
      `);
    })();
  }

  async down(db: Database.Database): Promise<void> {
    const ver = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='memento_schema_version'`)
      .get();
    if (ver) {
      db.prepare('DELETE FROM memento_schema_version WHERE version = ?').run('78.0');
    }
  }

  async validateAfter(db: Database.Database): Promise<void> {
    if (!tableSql(db)?.includes("'undelete'")) {
      throw new Error("Migration 078 did not add action 'undelete'");
    }
  }
}

export default ForgettingEventUndeleteMigration;
