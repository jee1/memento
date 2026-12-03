/**
 * Migration: 073 — supersede partial verdict and old-side quote (#1943)
 * Version: 73.0
 *
 * 대체 후보 판정에 partial(일부 값만 바뀜)을 더하고 옛 기억 본문 쪽 근거 인용 칸을 둔다.
 * verdict CHECK 를 바꾸려면 표를 다시 만들어야 해서 행을 그대로 옮긴다.
 * 옛 판정기(v2)의 확정은 95건 중 2건만 맞았다(#1943 재측정). 미기각 확정을 pending 으로 내리고
 * rejudge_requested_at 을 찍어 스캔이 고친 판정기로 다시 판정하게 한다. 원래 판정은 rationale 앞머리에 남긴다.
 * 되돌리지 않는다: down 은 버전 행만 지운다(partial 행과 새 칸이 남아 옛 CHECK 로 되돌릴 수 없다).
 */

export const LEGACY_REJUDGE_RATIONALE_PREFIX = '[v2 확정, #1943 재판정 대기] ';

import type Database from 'better-sqlite3';
import type { Migration } from '../types.js';

function tableSql(db: Database.Database): string | undefined {
  return (
    db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memory_supersede_candidate'`).get() as
      | { sql: string }
      | undefined
  )?.sql;
}

export class SupersedePartialVerdictMigration implements Migration {
  version = '73.0';
  name = 'supersede-partial-verdict';
  description = "Allow verdict 'partial' and add old_evidence_quote on memory_supersede_candidate (#1943)";

  async validateBefore(db: Database.Database): Promise<void> {
    if (!tableSql(db)) {
      throw new Error('Migration 073 requires memory_supersede_candidate');
    }
  }

  async up(db: Database.Database): Promise<void> {
    if (tableSql(db)?.includes("'partial'")) {
      return;
    }
    db.transaction(() => {
      db.exec(`
        CREATE TABLE memory_supersede_candidate_new (
          id                     TEXT PRIMARY KEY,
          old_memory_id          TEXT NOT NULL,
          new_memory_id          TEXT NOT NULL,
          owner_id               TEXT,
          project_id             TEXT,
          privacy_scope          TEXT NOT NULL,
          memory_type            TEXT NOT NULL,
          verdict                TEXT NOT NULL CHECK (verdict IN ('confirmed', 'partial', 'pending', 'compatible')),
          rationale              TEXT NOT NULL,
          evidence_quote         TEXT,
          old_evidence_quote     TEXT,
          rejudge_requested_at   TEXT,
          old_content_sha256     TEXT NOT NULL,
          new_content_sha256     TEXT NOT NULL,
          provider               TEXT NOT NULL,
          model                  TEXT NOT NULL,
          prompt_version         TEXT NOT NULL,
          input_hash             TEXT NOT NULL UNIQUE,
          llm_logical_request_id TEXT,
          created_at             TEXT NOT NULL,
          dismissed_at           TEXT,
          FOREIGN KEY (old_memory_id) REFERENCES memory_item(id) ON DELETE CASCADE,
          FOREIGN KEY (new_memory_id) REFERENCES memory_item(id) ON DELETE CASCADE
        );
        INSERT INTO memory_supersede_candidate_new (
          id, old_memory_id, new_memory_id, owner_id, project_id, privacy_scope, memory_type, verdict, rationale,
          evidence_quote, old_content_sha256, new_content_sha256, provider, model, prompt_version, input_hash,
          llm_logical_request_id, created_at, dismissed_at
        )
        SELECT id, old_memory_id, new_memory_id, owner_id, project_id, privacy_scope, memory_type, verdict, rationale,
               evidence_quote, old_content_sha256, new_content_sha256, provider, model, prompt_version, input_hash,
               llm_logical_request_id, created_at, dismissed_at
        FROM memory_supersede_candidate;
        DROP TABLE memory_supersede_candidate;
        ALTER TABLE memory_supersede_candidate_new RENAME TO memory_supersede_candidate;
        CREATE INDEX IF NOT EXISTS idx_memory_supersede_candidate_old
          ON memory_supersede_candidate(old_memory_id);
        CREATE INDEX IF NOT EXISTS idx_memory_supersede_candidate_new
          ON memory_supersede_candidate(new_memory_id);
      `);
      db.prepare(
        `UPDATE memory_supersede_candidate
         SET verdict = 'pending', rationale = @prefix || rationale, rejudge_requested_at = @now
         WHERE verdict = 'confirmed' AND dismissed_at IS NULL AND old_evidence_quote IS NULL`,
      ).run({ prefix: LEGACY_REJUDGE_RATIONALE_PREFIX, now: new Date().toISOString() });
    })();
  }

  async down(db: Database.Database): Promise<void> {
    const ver = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='memento_schema_version'`)
      .get();
    if (ver) {
      db.prepare('DELETE FROM memento_schema_version WHERE version = ?').run('73.0');
    }
  }

  async validateAfter(db: Database.Database): Promise<void> {
    const sql = tableSql(db) ?? '';
    if (!sql.includes("'partial'") || !sql.includes('old_evidence_quote') || !sql.includes('rejudge_requested_at')) {
      throw new Error('Migration 073 did not add partial verdict and old_evidence_quote');
    }
  }
}

export default SupersedePartialVerdictMigration;
