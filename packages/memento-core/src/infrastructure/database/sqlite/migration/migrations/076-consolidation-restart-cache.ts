/**
 * Migration: 076 — consolidation restart cache (#1972)
 * Version: 76.0
 *
 * 수면 정리가 재기동 뒤 첫 실행에서 두 메모리 캐시가 비어 후보를 처음부터 다시 계산한다.
 * 군집 판정 점수(cluster_judge_score)와 라벨을 뗀 군집용 벡터(consolidation_label_free_vector)를 남겨 둔다.
 * 둘 다 본문에서 다시 만들 수 있는 파생 값이라 지워도 다음 실행이 다시 채운다.
 * 점수는 판정기의 캐시 열쇠(모델, 질문 판, 두 본문 해시)와 같은 열쇠다. 벡터 행은 기억이 지워지면 함께 지운다(FK CASCADE).
 */

import type Database from 'better-sqlite3';
import type { Migration } from '../types.js';

const TABLES = ['cluster_judge_score', 'consolidation_label_free_vector'] as const;

function hasTable(db: Database.Database, name: string): boolean {
  return db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !== undefined;
}

export class ConsolidationRestartCacheMigration implements Migration {
  version = '76.0';
  name = 'consolidation-restart-cache';
  description = 'Persist cluster judge scores and label-free clustering vectors across restarts (#1972)';

  async validateBefore(_db: Database.Database): Promise<void> {}

  async up(db: Database.Database): Promise<void> {
    db.exec(`
      CREATE TABLE IF NOT EXISTS cluster_judge_score (
        cache_key    TEXT PRIMARY KEY,
        scope        TEXT NOT NULL,
        score        REAL NOT NULL,
        last_used_at TEXT NOT NULL
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS idx_cluster_judge_score_scope_used
        ON cluster_judge_score(scope, last_used_at);

      CREATE TABLE IF NOT EXISTS consolidation_label_free_vector (
        memory_id   TEXT PRIMARY KEY,
        content_key TEXT NOT NULL,
        embedding   BLOB NOT NULL,
        updated_at  TEXT NOT NULL,
        FOREIGN KEY (memory_id) REFERENCES memory_item(id) ON DELETE CASCADE
      );
    `);
  }

  async down(db: Database.Database): Promise<void> {
    for (const table of TABLES) {
      db.exec(`DROP TABLE IF EXISTS ${table};`);
    }
    const ver = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='memento_schema_version'`)
      .get();
    if (ver) {
      db.prepare('DELETE FROM memento_schema_version WHERE version = ?').run(this.version);
    }
  }

  async validateAfter(db: Database.Database): Promise<void> {
    for (const table of TABLES) {
      if (!hasTable(db, table)) {
        throw new Error(`Migration 076 did not create ${table}`);
      }
    }
  }
}
export default ConsolidationRestartCacheMigration;
