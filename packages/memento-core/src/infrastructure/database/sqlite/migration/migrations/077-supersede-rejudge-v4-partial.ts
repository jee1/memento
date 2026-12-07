/**
 * Migration: 077 — rejudge supersede-v4 partial verdicts (#1983)
 * Version: 77.0
 *
 * v4 판정기는 새 기억이 옛 사실을 다른 문장으로 다시 적은 쌍을 partial 로 내리기도 했다. 본문이 같으면
 * 다시 판정하지 않으므로 v4 의 미기각 partial 에 재판정 표시(073 의 rejudge_requested_at)를 남긴다.
 * 스캔이 남는 예산 안에서 지금 판으로 다시 판정한다.
 */

import type Database from 'better-sqlite3';
import type { Migration } from '../types.js';

export class SupersedeRejudgeV4PartialMigration implements Migration {
  version = '77.0';
  name = 'supersede-rejudge-v4-partial';
  description = 'Request rejudgment of supersede-v4 partial verdicts (#1983)';

  async validateBefore(_db: Database.Database): Promise<void> {}

  async up(db: Database.Database): Promise<void> {
    db.prepare(
      `UPDATE memory_supersede_candidate SET rejudge_requested_at = ?
       WHERE verdict = 'partial' AND dismissed_at IS NULL AND prompt_version LIKE 'supersede-v4-%'`,
    ).run(new Date().toISOString());
  }

  async down(db: Database.Database): Promise<void> {
    const ver = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='memento_schema_version'`)
      .get();
    if (ver) {
      db.prepare('DELETE FROM memento_schema_version WHERE version = ?').run(this.version);
    }
  }

  async validateAfter(_db: Database.Database): Promise<void> {}
}
