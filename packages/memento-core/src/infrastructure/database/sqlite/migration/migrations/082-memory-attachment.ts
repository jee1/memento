/**
 * Migration: 082 — memory_attachment (#1937 단계 3, spec 10.4)
 * Version: 82.0
 *
 * 복사본 보관의 행. 보관을 켜지 않은 설치에도 빈 표가 생긴다.
 * attachment_store_id 는 이 DB 의 무작위 값 하나다. 보관 폴더를 함께 쓰는 DB 들의 하위 폴더를 가른다(spec 10.3).
 * 외래키와 삭제 트리거를 두지 않는다. 행이 기억과 함께 지워지면 파일을 가리키는 기록이 사라진다. 정리가 기억과 조인해 죽은 행을 찾는다.
 * role 과 media_type 에 CHECK 를 두지 않는다. 뒤 단계의 영상과 줄인 복사본이 표를 다시 만들지 않고 들어온다.
 * down 은 표만 지운다. 복사본 파일은 보관 폴더에 남아 손으로 지운다.
 */

import type Database from 'better-sqlite3';
import type { Migration } from '../types.js';

export function memoryAttachmentDdl(): string {
  return `
    CREATE TABLE IF NOT EXISTS attachment_store_id (
      one INTEGER PRIMARY KEY CHECK (one = 1),
      id  TEXT NOT NULL
    );
    INSERT OR IGNORE INTO attachment_store_id (one, id) VALUES (1, lower(hex(randomblob(16))));
    CREATE TABLE IF NOT EXISTS memory_attachment (
      id            TEXT PRIMARY KEY,
      memory_id     TEXT NOT NULL,
      role          TEXT NOT NULL,
      source_sha256 TEXT NOT NULL,
      sha256        TEXT NOT NULL,
      store_folder  TEXT NOT NULL,
      media_type    TEXT NOT NULL,
      size_bytes    INTEGER NOT NULL,
      created_at    TEXT NOT NULL,
      UNIQUE (memory_id, source_sha256, role, store_folder)
    );
    CREATE INDEX IF NOT EXISTS idx_memory_attachment_sha ON memory_attachment (sha256);
  `;
}

const OBJECTS = ['attachment_store_id', 'memory_attachment', 'idx_memory_attachment_sha'] as const;

export class MemoryAttachmentMigration implements Migration {
  version = '82.0';
  name = 'memory-attachment';
  description = 'Create memory_attachment and attachment_store_id (#1937)';

  async validateBefore(db: Database.Database): Promise<void> {
    if (!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_item'`).get()) {
      throw new Error('Migration 082 requires memory_item');
    }
  }

  async up(db: Database.Database): Promise<void> {
    db.exec(memoryAttachmentDdl());
  }

  async down(db: Database.Database): Promise<void> {
    db.exec('DROP TABLE IF EXISTS memory_attachment; DROP TABLE IF EXISTS attachment_store_id');
    if (db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memento_schema_version'`).get()) {
      db.prepare('DELETE FROM memento_schema_version WHERE version = ?').run(this.version);
    }
  }

  async validateAfter(db: Database.Database): Promise<void> {
    const found = db
      .prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN (${OBJECTS.map(() => '?').join(', ')})`)
      .get(...OBJECTS) as { n: number };
    if (found.n !== OBJECTS.length) throw new Error('Migration 082 did not create the attachment tables and index');
  }
}

export default MemoryAttachmentMigration;
