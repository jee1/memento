/**
 * Migration: 045 — vec 인덱스 고아 행 정리
 * Version: 45.0
 *
 * `INSERT OR REPLACE INTO memory_embedding`이 DELETE 트리거를 건너뛰는 바람에
 * 재임베딩할 때마다 vec0 테이블에 아무도 참조하지 않는 행이 남았다. 쓰기 경로는
 * `memory-embedding-write.ts`에서 고쳤고, 이 마이그레이션은 이미 쌓인 행을 치운다.
 *
 * 고아 행은 결과로 나오지 않지만 KNN의 LIMIT 예산을 먼저 소진한다. 실측: 8213행이어야
 * 할 memory_item_vec_minilm이 16417행이었고, 그중 8204행이 고아였다.
 */

import type Database from 'better-sqlite3';
import type { Migration } from '../types.js';
import { countOrphanVecRows, deleteOrphanVecRows } from '../../../../../shared/utils/vec-orphan-rows.js';

export { deleteOrphanVecRows };

export class VecOrphanCleanupMigration implements Migration {
  version = '45.0';
  name = 'vec-orphan-cleanup';
  description = 'Delete vec0 index rows left behind by INSERT OR REPLACE on memory_embedding';

  async validateBefore(db: Database.Database): Promise<void> {
    const exists = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_embedding'")
      .get();
    if (!exists) throw new Error('Migration 045 requires the memory_embedding table');
  }

  async up(db: Database.Database): Promise<void> {
    deleteOrphanVecRows(db);
  }

  /** 삭제한 행은 재생성할 수 없다. 되돌릴 것이 없으므로 no-op이다. */
  async down(_db: Database.Database): Promise<void> {
    // no-op
  }

  async validateAfter(db: Database.Database): Promise<void> {
    const left = countOrphanVecRows(db);
    if (left > 0) throw new Error(`Migration 045 left ${left} orphan vec rows`);
  }
}

export default VecOrphanCleanupMigration;
