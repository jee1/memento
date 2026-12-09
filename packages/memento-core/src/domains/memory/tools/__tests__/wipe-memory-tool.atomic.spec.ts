/**
 * wipe_memory 는 기억과 딸린 행을 한 트랜잭션으로 지운다.
 * 중간 단계가 실패하면 아무것도 지우지 않고 오류로 답한다.
 */

import { createHash } from 'crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';

import { ForgetTool } from '../forget-tool.js';
import { WipeMemoryTool } from '../wipe-memory-tool.js';
import type { ToolContext } from '../../../../tools/types.js';
import {
  cleanupTestDatabase,
  createTestMemory,
  setupTestDatabase,
} from '../../../../test/helpers/test-database.js';

/** 기억 id 를 담는 열. 지운 뒤 이 열에 그 id 가 남으면 안 된다 */
const MEMORY_ID_COLUMNS = [
  'memory_id',
  'source_id',
  'target_id',
  'old_memory_id',
  'new_memory_id',
  'summary_memory_id',
  'merge_target_memory_id',
];
/** 지운 기록 자체라 남는 표 */
const RETAINED_TABLES = new Set(['memory_forgetting_event', 'audit_log']);

function rowsReferencing(db: Database.Database, id: string): Record<string, number> {
  const tables = db
    .prepare(
      `SELECT name FROM sqlite_master
        WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL TABLE%'`,
    )
    .all() as Array<{ name: string }>;
  const found: Record<string, number> = {};
  for (const { name } of tables) {
    if (RETAINED_TABLES.has(name)) continue;
    const columns = (db.prepare(`PRAGMA table_info("${name}")`).all() as Array<{ name: string }>)
      .map((c) => c.name)
      .filter((c) => MEMORY_ID_COLUMNS.includes(c));
    if (name === 'memory_item') columns.push('id');
    for (const column of columns) {
      const { n } = db.prepare(`SELECT COUNT(*) AS n FROM "${name}" WHERE "${column}" = ?`).get(id) as { n: number };
      if (n > 0) found[`${name}.${column}`] = n;
    }
  }
  return found;
}

function seedRelated(db: Database.Database, memId: string, otherId: string): number {
  const vector = Buffer.from(new Float32Array(64).fill(0.5).buffer);
  const { lastInsertRowid } = db
    .prepare(
      `INSERT INTO memory_embedding (memory_id, embedding_provider, projection_type, embedding, dim, dimensions, model)
       VALUES (?, 'mock', 'native', ?, 64, 64, 'mock')`,
    )
    .run(memId, vector);
  db.prepare(
    `INSERT INTO memory_relation (source_id, target_id, relation_type, confidence, created_at)
     VALUES (?, ?, 'RELATES_TO', 0.9, datetime('now'))`,
  ).run(memId, otherId);
  db.prepare(
    `INSERT INTO memory_link (source_id, target_id, relation_type, created_at)
     VALUES (?, ?, 'cause_of', datetime('now'))`,
  ).run(otherId, memId);
  const { lastInsertRowid: tagId } = db.prepare(`INSERT INTO memory_tag (name) VALUES ('wipe-atomic')`).run();
  db.prepare(`INSERT INTO memory_item_tag (memory_id, tag_id) VALUES (?, ?)`).run(memId, tagId);
  db.prepare(`INSERT INTO feedback_event (memory_id, event, score) VALUES (?, 'helpful', 1)`).run(memId);
  return Number(lastInsertRowid);
}

describe('WipeMemoryTool atomic wipe', () => {
  let tool: WipeMemoryTool;
  let db: Database.Database;
  let context: ToolContext;

  beforeEach(async () => {
    tool = new WipeMemoryTool();
    db = await setupTestDatabase();
    context = { db, services: {} as any, agentId: 'admin-agent' };
  });

  afterEach(async () => {
    await cleanupTestDatabase(db);
  });

  it('removes the memory and every row that references it, vector index and FTS included', async () => {
    const memId = createTestMemory(db, { content: 'wipe atomic target phrase', type: 'episodic' });
    const otherId = createTestMemory(db, { content: 'neighbour memory', type: 'episodic' });
    const embeddingRowId = seedRelated(db, memId, otherId);
    expect(Object.keys(rowsReferencing(db, memId)).length).toBeGreaterThan(5);
    const vecBefore = db.prepare('SELECT COUNT(*) AS n FROM memory_item_vec_mock WHERE rowid = ?').get(embeddingRowId) as { n: number };
    expect(vecBefore.n).toBe(1);

    const result = await tool.handle({ id: memId, zero_fill: true }, context);
    const payload = JSON.parse(result.content[0].text);

    expect(payload.eradicated_ids).toEqual([memId]);
    expect(rowsReferencing(db, memId)).toEqual({});
    const vecAfter = db.prepare('SELECT COUNT(*) AS n FROM memory_item_vec_mock WHERE rowid = ?').get(embeddingRowId) as { n: number };
    expect(vecAfter.n).toBe(0);
    const fts = db.prepare(`SELECT COUNT(*) AS n FROM memory_item_fts WHERE memory_item_fts MATCH 'phrase'`).get() as { n: number };
    expect(fts.n).toBe(0);
    expect(db.prepare('SELECT id FROM memory_item WHERE id = ?').get(otherId)).toBeDefined();
  });

  it('answers with an error and keeps everything when the vector zero-fill fails', async () => {
    const memId = createTestMemory(db, { content: 'zero fill failure target', type: 'episodic' });
    const otherId = createTestMemory(db, { content: 'neighbour memory', type: 'episodic' });
    seedRelated(db, memId, otherId);
    const before = rowsReferencing(db, memId);
    db.exec(`CREATE TRIGGER fail_zero_fill BEFORE UPDATE ON memory_embedding BEGIN SELECT RAISE(ABORT, 'zero fill blocked'); END;`);

    await expect(tool.handle({ id: memId, zero_fill: true }, context)).rejects.toThrow('zero fill blocked');

    expect(rowsReferencing(db, memId)).toEqual(before);
  });

  it('answers with an error and keeps everything when a related row cannot be deleted', async () => {
    const memId = createTestMemory(db, { content: 'relation failure target', type: 'episodic' });
    const otherId = createTestMemory(db, { content: 'neighbour memory', type: 'episodic' });
    seedRelated(db, memId, otherId);
    const before = rowsReferencing(db, memId);
    db.exec(`CREATE TRIGGER fail_relation_delete BEFORE DELETE ON memory_relation BEGIN SELECT RAISE(ABORT, 'relation delete blocked'); END;`);

    await expect(tool.handle({ id: memId, zero_fill: false }, context)).rejects.toThrow('relation delete blocked');

    expect(rowsReferencing(db, memId)).toEqual(before);
  });

  it('blanks the promotion candidates that hold a copy of the wiped memory text and keeps their fingerprints', async () => {
    const memId = createTestMemory(db, { content: 'promoted copy wipe target', type: 'semantic' });
    const summaryId = createTestMemory(db, { content: 'session summary', type: 'episodic' });
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO agent_session (id, adapter_name, adapter_version, contract_version, status, started_at, last_event_at)
       VALUES ('sess-1', 'test', '1', 1, 'COMPLETED', ?, ?)`,
    ).run(now, now);
    const insertCandidate = db.prepare(
      `INSERT INTO agent_memory_promotion_candidate
         (id, fingerprint, session_id, summary_memory_id, target_type, category, content, confidence,
          evidence_observation_ids_json, status, memory_id, merge_target_memory_id, created_at, updated_at)
       VALUES (?, ?, 'sess-1', ?, 'semantic', 'decision', ?, 0.9, '[]', ?, ?, ?, ?, ?)`,
    );
    insertCandidate.run('cand-approved', 'fp-approved', summaryId, 'promoted copy wipe target', 'approved', memId, null, now, now);
    insertCandidate.run('cand-merge', 'fp-merge', summaryId, 'promoted copy wipe target', 'pending', null, memId, now, now);
    insertCandidate.run('cand-other', 'fp-other', summaryId, 'unrelated candidate', 'pending', null, null, now, now);

    await tool.handle({ id: memId, zero_fill: false }, context);

    // fingerprint 가 남아야 같은 세션을 다시 요약해도 지운 글로 후보를 다시 만들지 않는다
    expect(db.prepare('SELECT id, fingerprint, content, status FROM agent_memory_promotion_candidate ORDER BY id').all()).toEqual([
      { id: 'cand-approved', fingerprint: 'fp-approved', content: '', status: 'approved' },
      { id: 'cand-merge', fingerprint: 'fp-merge', content: '', status: 'rejected' },
      { id: 'cand-other', fingerprint: 'fp-other', content: 'unrelated candidate', status: 'pending' },
    ]);
  });

  it('answers with an error and keeps the memory when the audit record cannot be written', async () => {
    const memId = createTestMemory(db, { content: 'audit failure target', type: 'episodic' });
    db.exec(`CREATE TRIGGER fail_audit BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'audit blocked'); END;`);

    await expect(tool.handle({ id: memId }, context)).rejects.toThrow('audit blocked');

    expect(db.prepare('SELECT id FROM memory_item WHERE id = ?').get(memId)).toBeDefined();
  });

  it('refuses to wipe on a connection without foreign keys, leaving every row in place', async () => {
    const memId = createTestMemory(db, { content: 'foreign keys off target', type: 'episodic' });
    const otherId = createTestMemory(db, { content: 'neighbour memory', type: 'episodic' });
    seedRelated(db, memId, otherId);
    const before = rowsReferencing(db, memId);
    db.pragma('foreign_keys = OFF');

    await expect(tool.handle({ id: memId }, context)).rejects.toThrow('foreign_keys');

    expect(rowsReferencing(db, memId)).toEqual(before);
  });

  it('reports audit_hash as the plain SHA-256 digest of the sorted wiped ids', async () => {
    const a = createTestMemory(db, { id: 'mem_wipe_b', content: 'expired b', type: 'episodic' });
    const b = createTestMemory(db, { id: 'mem_wipe_a', content: 'expired a', type: 'episodic' });
    db.prepare("UPDATE memory_item SET is_deleted = 1, deleted_at = datetime('now', '-40 days') WHERE id IN (?, ?)").run(a, b);

    const result = await tool.handle({ retention_purge: true, retention_days: 30 }, context);
    const payload = JSON.parse(result.content[0].text);

    expect(payload.audit_hash).toBe(createHash('sha256').update('mem_wipe_a,mem_wipe_b').digest('hex'));
  });
});

describe('ForgetTool hard delete', () => {
  let db: Database.Database;

  beforeEach(async () => {
    db = await setupTestDatabase();
  });

  afterEach(async () => {
    await cleanupTestDatabase(db);
  });

  it('removes every row that references the memory', async () => {
    const memId = createTestMemory(db, { content: 'forget hard target', type: 'episodic' });
    const otherId = createTestMemory(db, { content: 'neighbour memory', type: 'episodic' });
    seedRelated(db, memId, otherId);

    await new ForgetTool().handle({ id: memId, hard: true, confirm: true }, { db, services: {} as any });

    expect(rowsReferencing(db, memId)).toEqual({});
  });
});
