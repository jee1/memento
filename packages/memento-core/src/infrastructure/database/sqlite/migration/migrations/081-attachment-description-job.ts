/**
 * Migration: 081 — attachment_description_job (#1937 단계 9, spec 21.3)
 * Version: 81.0
 *
 * 그림 설명 작업 표, 기억 삭제 트리거 둘. 기능이 꺼진 설치에도 빈 표가 생긴다.
 * 외래키를 두지 않는 까닭은 079 와 같다. 영구 삭제가 행을 함께 지우면 정리가 읽을 자식 기록과 사본 이름(작업 id)이 사라진다.
 * 삭제 트리거는 기억을 지우는 그 트랜잭션 안에서 그 기억의 행(state 가 queued, running 인 것)을 cancelled 로 둔다.
 * down 은 표와 트리거를 지운다. 대기 중이던 그림 사본은 <DB 폴더>/tmp/describe-spool 에 남아 손으로 지운다.
 */

import type Database from 'better-sqlite3';
import type { Migration } from '../types.js';

export function attachmentDescriptionJobDdl(): string {
  return `
    CREATE TABLE IF NOT EXISTS attachment_description_job (
      id              TEXT PRIMARY KEY,
      memory_id       TEXT NOT NULL,
      state           TEXT NOT NULL CHECK (state IN ('queued', 'running', 'cancelled')),
      next_attempt_at INTEGER NOT NULL,
      interrupts      INTEGER NOT NULL DEFAULT 0,
      unavailable     INTEGER NOT NULL DEFAULT 0,
      rejects         INTEGER NOT NULL DEFAULT 0,
      lease_owner     TEXT,
      lease_until     INTEGER,
      child           TEXT,
      created_at      TEXT NOT NULL,
      started_at      TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_attachment_description_job_due
      ON attachment_description_job(state, next_attempt_at);
    CREATE INDEX IF NOT EXISTS idx_attachment_description_job_memory
      ON attachment_description_job(memory_id);
    CREATE TRIGGER IF NOT EXISTS trg_attachment_description_job_soft_delete
      AFTER UPDATE OF is_deleted ON memory_item
      WHEN NEW.is_deleted = 1 AND COALESCE(OLD.is_deleted, 0) = 0
    BEGIN
      UPDATE attachment_description_job SET state = 'cancelled'
        WHERE memory_id = NEW.id AND state IN ('queued', 'running');
    END;
    CREATE TRIGGER IF NOT EXISTS trg_attachment_description_job_hard_delete
      AFTER DELETE ON memory_item
    BEGIN
      UPDATE attachment_description_job SET state = 'cancelled'
        WHERE memory_id = OLD.id AND state IN ('queued', 'running');
    END;
  `;
}

const OBJECTS = [
  'attachment_description_job',
  'trg_attachment_description_job_soft_delete',
  'trg_attachment_description_job_hard_delete',
] as const;

export class AttachmentDescriptionJobMigration implements Migration {
  version = '81.0';
  name = 'attachment-description-job';
  description = 'Create attachment_description_job and the memory delete triggers (#1937)';

  async validateBefore(db: Database.Database): Promise<void> {
    if (!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_item'`).get()) {
      throw new Error('Migration 081 requires memory_item');
    }
  }

  async up(db: Database.Database): Promise<void> {
    db.exec(attachmentDescriptionJobDdl());
  }

  async down(db: Database.Database): Promise<void> {
    db.exec(`
      DROP TRIGGER IF EXISTS trg_attachment_description_job_soft_delete;
      DROP TRIGGER IF EXISTS trg_attachment_description_job_hard_delete;
      DROP TABLE IF EXISTS attachment_description_job;
    `);
    if (db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memento_schema_version'`).get()) {
      db.prepare('DELETE FROM memento_schema_version WHERE version = ?').run(this.version);
    }
  }

  async validateAfter(db: Database.Database): Promise<void> {
    const found = db
      .prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN (${OBJECTS.map(() => '?').join(', ')})`)
      .get(...OBJECTS) as { n: number };
    if (found.n !== OBJECTS.length) throw new Error('Migration 081 did not create the description table and triggers');
  }
}

export default AttachmentDescriptionJobMigration;
