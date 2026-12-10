/**
 * Migration: 079 — attachment_transcription_job (#1937 단계 4, spec 19.2)
 * Version: 79.0
 *
 * 소리 첨부의 받아쓰기 작업 표와 기억 삭제 트리거 둘. 기능이 꺼진 설치에도 빈 표가 생긴다.
 * 외래키를 두지 않는다. 영구 삭제가 행을 함께 지우면 정리가 읽을 자식 기록과 사본 이름(작업 id)이 사라진다.
 * 삭제 트리거는 기억을 지우는 그 트랜잭션 안에서 그 기억의 행(할 일과 같은 소리 표지 done)을 모두, 그 소리를 가리키는 값을
 * 빈 값으로 덮어 cancelled 로 둔다(연결의 secure_delete = FAST 와 wipe_memory 의 ON 구간이 옛 칸을 0 으로 채운다, spec 19.2). 정리가 사본과 행을 지운다.
 * done 행을 바로 지우지 않는 까닭: 끝내기 커밋 뒤 사본을 지우기 전에 서버가 죽었으면, 행이 없어진 사본은 10분 나이 조건에 걸려 남는다.
 * down 은 표와 트리거를 지운다. 대기 중이던 받아쓰기 사본 파일은 <DB 폴더>/tmp/stt-spool 에 남아 손으로 지운다.
 */

import type Database from 'better-sqlite3';
import type { Migration } from '../types.js';

export function attachmentTranscriptionJobDdl(): string {
  return `
    CREATE TABLE IF NOT EXISTS attachment_transcription_job (
      id          TEXT PRIMARY KEY,
      memory_id   TEXT NOT NULL,
      sha256      TEXT NOT NULL,
      state       TEXT NOT NULL CHECK (state IN ('queued', 'running', 'done', 'cancelled')),
      spool_ext   TEXT NOT NULL CHECK (spool_ext IN ('wav', 'flac', 'ogg', 'mp3', 'm4a')),
      size_bytes  INTEGER NOT NULL,
      duration_ms INTEGER NOT NULL,
      text_budget INTEGER NOT NULL,
      attempts    INTEGER NOT NULL DEFAULT 0,
      lease_owner TEXT,
      lease_until INTEGER,
      child       TEXT,
      created_at  TEXT NOT NULL,
      started_at  TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_attachment_transcription_job_state
      ON attachment_transcription_job(state, created_at);
    CREATE INDEX IF NOT EXISTS idx_attachment_transcription_job_memory
      ON attachment_transcription_job(memory_id);
    CREATE INDEX IF NOT EXISTS idx_attachment_transcription_job_sha
      ON attachment_transcription_job(sha256);
    CREATE TRIGGER IF NOT EXISTS trg_attachment_transcription_job_soft_delete
      AFTER UPDATE OF is_deleted ON memory_item
      WHEN NEW.is_deleted = 1 AND COALESCE(OLD.is_deleted, 0) = 0
    BEGIN
      UPDATE attachment_transcription_job SET state = 'cancelled', sha256 = '', memory_id = '', size_bytes = 0, duration_ms = 0
        WHERE memory_id = NEW.id AND state IN ('queued', 'running', 'done');
    END;
    CREATE TRIGGER IF NOT EXISTS trg_attachment_transcription_job_hard_delete
      AFTER DELETE ON memory_item
    BEGIN
      UPDATE attachment_transcription_job SET state = 'cancelled', sha256 = '', memory_id = '', size_bytes = 0, duration_ms = 0
        WHERE memory_id = OLD.id AND state IN ('queued', 'running', 'done');
    END;
  `;
}

const OBJECTS = [
  'attachment_transcription_job',
  'trg_attachment_transcription_job_soft_delete',
  'trg_attachment_transcription_job_hard_delete',
] as const;

export class AttachmentTranscriptionJobMigration implements Migration {
  version = '79.0';
  name = 'attachment-transcription-job';
  description = 'Create attachment_transcription_job and its memory delete triggers (#1937)';

  async validateBefore(db: Database.Database): Promise<void> {
    if (!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_item'`).get()) {
      throw new Error('Migration 079 requires memory_item');
    }
  }

  async up(db: Database.Database): Promise<void> {
    db.exec(attachmentTranscriptionJobDdl());
  }

  async down(db: Database.Database): Promise<void> {
    db.exec(`
      DROP TRIGGER IF EXISTS trg_attachment_transcription_job_soft_delete;
      DROP TRIGGER IF EXISTS trg_attachment_transcription_job_hard_delete;
      DROP TABLE IF EXISTS attachment_transcription_job;
    `);
    if (db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memento_schema_version'`).get()) {
      db.prepare('DELETE FROM memento_schema_version WHERE version = ?').run(this.version);
    }
  }

  async validateAfter(db: Database.Database): Promise<void> {
    const found = db
      .prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN (${OBJECTS.map(() => '?').join(', ')})`)
      .get(...OBJECTS) as { n: number };
    if (found.n !== OBJECTS.length) throw new Error('Migration 079 did not create the transcription job table and triggers');
  }
}

export default AttachmentTranscriptionJobMigration;
