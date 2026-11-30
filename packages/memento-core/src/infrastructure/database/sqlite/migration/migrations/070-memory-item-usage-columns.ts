/**
 * Migration: 070 — memory_item 사용 통계 컬럼 보장 (#1864)
 * Version: 70.0
 *
 * `view_count`, `cite_count`, `edit_count` 는 schema.sql 에 있다. 그 컬럼이 생기기 전에 만든 DB 에는
 * 옛 `npm run db:migrate`(sqlite/migrate.ts)만 이 컬럼을 더했다. migrate.ts 를 지우면서 그 일을 여기로 옮긴다.
 * 세 컬럼이 이미 있는 DB 에서는 아무것도 바꾸지 않는다.
 */

import type Database from 'better-sqlite3';
import type { Migration } from '../types.js';

const USAGE_COLUMNS = ['view_count', 'cite_count', 'edit_count'] as const;

function missingUsageColumns(db: Database.Database): string[] {
  const present = new Set(
    (db.prepare(`SELECT name FROM pragma_table_info('memory_item')`).all() as Array<{ name: string }>).map((c) => c.name),
  );
  if (present.size === 0) return [];
  return USAGE_COLUMNS.filter((column) => !present.has(column));
}

export class MemoryItemUsageColumnsMigration implements Migration {
  version = '70.0';
  name = 'memory-item-usage-columns';
  description = 'Add view_count, cite_count, edit_count to memory_item when missing (#1864)';

  async validateBefore(_db: Database.Database): Promise<void> {}

  async up(db: Database.Database): Promise<void> {
    for (const column of missingUsageColumns(db)) {
      db.exec(`ALTER TABLE memory_item ADD COLUMN ${column} INTEGER DEFAULT 0`);
    }
  }

  async down(db: Database.Database): Promise<void> {
    const ver = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='memento_schema_version'`)
      .get();
    if (ver) {
      db.prepare('DELETE FROM memento_schema_version WHERE version = ?').run(this.version);
    }
  }

  async validateAfter(db: Database.Database): Promise<void> {
    const missing = missingUsageColumns(db);
    if (missing.length > 0) {
      throw new Error(`Migration 070 left memory_item without ${missing.join(', ')}`);
    }
  }
}
