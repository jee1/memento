/**
 * Migration: 075 — supersede judge failure log (#1939)
 * Version: 75.0
 *
 * 대체 후보 판정에서 모델 응답을 읽지 못한(parse_failed) 쌍을 같은 입력 단위로 센다. 입력은 판정 이력과 같은
 * input_hash(프롬프트 판, 제공자, 모델, 두 기억 본문)라 모델을 바꾸면 다시 판정한다.
 * 판정 이력에 안 남으면 같은 쌍을 매 실행마다 다시 불러 하루 판정 상한과 유료 호출을 먹는다. 일정 횟수 뒤 건너뛰는 데 쓴다.
 * 기억이 지워지면 함께 지운다(FK CASCADE).
 */

import type Database from 'better-sqlite3';
import type { Migration } from '../types.js';

const TABLE = 'memory_supersede_judge_failure';

function hasTable(db: Database.Database): boolean {
  return db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(TABLE) !== undefined;
}

export class SupersedeJudgeFailureMigration implements Migration {
  version = '75.0';
  name = 'supersede-judge-failure';
  description = 'Count supersede judge parse failures per pair input (#1939)';

  async validateBefore(_db: Database.Database): Promise<void> {}

  async up(db: Database.Database): Promise<void> {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ${TABLE} (
        old_memory_id  TEXT NOT NULL,
        new_memory_id  TEXT NOT NULL,
        input_hash     TEXT NOT NULL,
        failure_count  INTEGER NOT NULL DEFAULT 1,
        last_reason    TEXT NOT NULL,
        last_failed_at TEXT NOT NULL,
        PRIMARY KEY (old_memory_id, new_memory_id, input_hash),
        FOREIGN KEY (old_memory_id) REFERENCES memory_item(id) ON DELETE CASCADE,
        FOREIGN KEY (new_memory_id) REFERENCES memory_item(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_memory_supersede_judge_failure_new ON ${TABLE}(new_memory_id);
    `);
  }

  async down(db: Database.Database): Promise<void> {
    db.exec(`DROP TABLE IF EXISTS ${TABLE};`);
    const ver = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='memento_schema_version'`)
      .get();
    if (ver) {
      db.prepare('DELETE FROM memento_schema_version WHERE version = ?').run(this.version);
    }
  }

  async validateAfter(db: Database.Database): Promise<void> {
    if (!hasTable(db)) {
      throw new Error(`Migration 075 did not create ${TABLE}`);
    }
  }
}

export default SupersedeJudgeFailureMigration;
