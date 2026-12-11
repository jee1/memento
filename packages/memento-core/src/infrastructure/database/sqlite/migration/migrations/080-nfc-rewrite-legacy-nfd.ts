/**
 * Migration: 080 — 옛 NFD 글을 NFC 로 고쳐 쓴다 (#2028, #2026 후속)
 * Version: 80.0
 *
 * 테이블과 컬럼을 바꾸지 않는다. #2026 은 들어오는 글을 NFC 로 맞췄지만 그 전에 NFD 로 저장된 행(macOS 파일 이름,
 * macOS PDF 글)은 그대로 남았다. 그 행을 NFC 로 고쳐 써서 검색과 같은 글 재확인이 한 꼴만 보게 한다.
 * NFC 만 쓴다(NFKC 아님, 호환 한자와 KS X 1001 기호 구간은 그대로, unicode-nfc.ts).
 * 바꿀 행이 없으면 아무것도 쓰지 않는다. 같은 글이 된 두 행은 지우거나 합치지 않고 수만 로그에 남긴다.
 * 본문이 바뀐 행의 임베딩은 트리거가 지우고 embedding_reconciliation 잡이 다시 만든다. 본문 해시에 묶인 대체 판정
 * 기록은 새 해시로 옮긴다. 절차 실행 근거(procedural_execution_evidence)는 append-only 라 옮기지 못해 그 행의 근거는
 * 새 본문과 맞지 않게 된다. core, vault 의 updated_at 은 갱신 트리거가 마이그레이션 시각으로 바꾼다.
 */

import type Database from 'better-sqlite3';
import {
  PROJECT_ID_TABLES,
  rewriteLegacyNfdKeyValueRows,
  rewriteLegacyNfdMemoryRows,
  rewriteLegacyNfdProjectIds,
  rewriteLegacyNfdPromotionCandidates,
  tablesWithLegacyNfd,
} from '../../../../../shared/utils/legacy-nfd-rewrite.js';
import { logger } from '../../../../../shared/utils/logger.js';
import type { Migration } from '../types.js';

function tableExists(db: Database.Database, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

export class NfcRewriteLegacyNfdMigration implements Migration {
  version = '80.0';
  name = 'nfc-rewrite-legacy-nfd';
  description = 'Data only: rewrite NFD text stored before #2026 to NFC (#2028)';

  async validateBefore(db: Database.Database): Promise<void> {
    if (!tableExists(db, 'memory_item')) {
      throw new Error('Migration 080 requires the memory_item table');
    }
  }

  async up(db: Database.Database): Promise<void> {
    const memory = rewriteLegacyNfdMemoryRows(db);
    const none = { rows: 0, keptKeyIds: [] as string[] };
    const core = tableExists(db, 'core_memory') ? rewriteLegacyNfdKeyValueRows(db, 'core_memory') : none;
    const vault = tableExists(db, 'knowledge_vault') ? rewriteLegacyNfdKeyValueRows(db, 'knowledge_vault') : none;
    const promotions = tableExists(db, 'agent_memory_promotion_candidate') ? rewriteLegacyNfdPromotionCandidates(db) : 0;
    const projectIds = Object.fromEntries(
      PROJECT_ID_TABLES.filter(({ table }) => tableExists(db, table)).map(({ table, pk }) => [
        table,
        rewriteLegacyNfdProjectIds(db, table, pk),
      ]),
    );
    logger.info('Migration 080 NFC rewrite', {
      memory_item_rows: memory.rows,
      memory_item_columns: memory.columns,
      same_content_pairs: memory.sameContentPairs,
      core_memory_rows: core.rows,
      // 같은 agent 에 NFC 키가 있어 NFD 키로 남긴 행. key 입력은 NFC 로 맞추므로 이 id 로 찾아 정리한다
      core_memory_kept_key_ids: core.keptKeyIds,
      knowledge_vault_rows: vault.rows,
      knowledge_vault_kept_key_ids: vault.keptKeyIds,
      promotion_candidate_rows: promotions,
      project_id_rows: projectIds,
    });
  }

  async down(db: Database.Database): Promise<void> {
    // 글을 되돌리지 않는다. 옛 바이트는 실행기가 적용 전에 만든 자동 백업에 있다
    const ver = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='memento_schema_version'`)
      .get();
    if (ver) {
      db.prepare('DELETE FROM memento_schema_version WHERE version = ?').run(this.version);
    }
  }

  async validateAfter(db: Database.Database): Promise<void> {
    const left = tablesWithLegacyNfd(db, (name) => tableExists(db, name));
    if (left.length > 0) {
      throw new Error(`Migration 080 left NFD text in ${left.join(', ')}`);
    }
  }
}
